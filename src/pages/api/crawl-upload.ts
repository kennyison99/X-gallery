import { env } from 'cloudflare:workers';
import type { APIRoute } from 'astro';
import { generateAutoTags } from '../../lib/auto-tags';
import {
  contentTypeForFilename,
  wouldExceedStorage,
  addStorageBytes,
  isVideoKey,
} from '../../lib/storage';
import { normalizeAuthorInput } from '../../lib/admin-dashboard';
import { createBumpDirectoryVersionStmt } from '../../lib/directory-data';
import { classifyMediaKeys } from '../../lib/media-classifier';
import { createImageTagStatements } from '../../lib/image-tags';
import { verifySecret } from '../../lib/auth';


/**
 * POST /api/crawl-upload
 * Batch upload endpoint for the GitHub Actions crawl script.
 * Accepts FormData with image files and metadata.
 * Protected by CRAWL_API_KEY environment variable.
 */
export const POST: APIRoute = async ({ request }) => {
  if (!env || !env.DB || !env.BUCKET) {
    return new Response(JSON.stringify({ error: 'D1 or R2 binding is not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  try {
    const formData = await request.formData();
    
    // Fail-closed constant-time API key authentication
    const apiKey = (formData.get('api_key') as string | null) ?? request.headers.get('X-API-Key');
    const expectedKey = (env as any).CRAWL_API_KEY;
    if (!(await verifySecret(apiKey, expectedKey))) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const files = formData.getAll('file') as File[];
    const existingR2KeysStr = formData.get('r2_keys') as string | null;
    const authorInput = normalizeAuthorInput(
      formData.get('author'),
      formData.get('author_display_name'),
    );
    const authorUrl = formData.get('author_url') as string | null;
    const postUrl = formData.get('post_url') as string | null;
    const checkOnly = formData.get('check_only') === 'true';
    const title = formData.get('title') as string | null;
    const description = formData.get('description') as string | null;
    const createdAt = formData.get('created_at') as string | null;

    if (!authorInput.handle) {
      return new Response(JSON.stringify({ error: 'Author is required' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    const existingPost = postUrl
      ? await env.DB.prepare('SELECT id FROM images WHERE post_url = ?').bind(postUrl).first()
      : null;
    if (checkOnly) {
      return new Response(JSON.stringify({
        success: !existingPost,
        skipped: !!existingPost,
        message: existingPost ? `Post "${postUrl}" already exists` : undefined,
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (existingPost) {
      return new Response(JSON.stringify({
        success: false,
        skipped: true,
        message: `Post "${postUrl}" already exists`
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let firstFileName = '';
    if (existingR2KeysStr) {
      const keys = existingR2KeysStr.split(',').map(k => k.trim()).filter(Boolean);
      if (keys.length > 0) {
        firstFileName = keys[0];
      }
    } else {
      const validFiles = files.filter(f => f && f.size > 0);
      if (validFiles.length > 0) {
        const rawName = validFiles[0].name.replace(/[^a-zA-Z0-9.-]/g, '_');
        const prefix = `${authorInput.handle}_`;
        const cleanName = rawName.startsWith(prefix) ? rawName.slice(prefix.length) : rawName;
        firstFileName = `${authorInput.handle}/${cleanName}`;
      }
    }

    if (!firstFileName) {
      return new Response(JSON.stringify({ error: 'No files or R2 keys provided' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }

    // Check for duplicate: same author + same original filename pattern.
    // published IN (0, 1) matches every row but lets SQLite seek the author index.
    let existingCheck = await env.DB.prepare(
      'SELECT id FROM images WHERE published IN (0, 1) AND author = ? AND instr(r2_keys, ?) > 0'
    ).bind(authorInput.handle, firstFileName).first();

    if (!existingCheck && firstFileName.includes('/')) {
      const legacyKey = firstFileName.replace('/', '_');
      existingCheck = await env.DB.prepare(
        'SELECT id FROM images WHERE published IN (0, 1) AND author = ? AND instr(r2_keys, ?) > 0'
      ).bind(authorInput.handle, legacyKey).first();
    }

    if (existingCheck) {
      return new Response(JSON.stringify({
        success: false,
        skipped: true,
        message: `Image "${firstFileName}" already exists for @${authorInput.handle}`
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
    }

    let r2Keys: string[] = [];
    let photoBytes = 0;
    let videoBytes = 0;

    if (existingR2KeysStr) {
      r2Keys = existingR2KeysStr.split(',').map(k => k.trim()).filter(Boolean);
      const metas = await Promise.all(r2Keys.map((key) => env.BUCKET.head(key)));
      for (const [index, key] of r2Keys.entries()) {
        const size = metas[index]?.size || 0;
        if (isVideoKey(key)) {
          videoBytes += size;
        } else {
          photoBytes += size;
        }
      }
    } else {
      const validFiles = files.filter(f => f && f.size > 0);
      const incomingBytes = validFiles.reduce((sum, f) => sum + f.size, 0);

      // Storage guard
      if (await wouldExceedStorage(incomingBytes)) {
        return new Response(JSON.stringify({
          error: '儲存空間不足：R2 用量已接近 10GB 上限，請先刪除舊資料再上傳。',
        }), {
          status: 507,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      for (const file of validFiles) {
        if (isVideoKey(file.name)) {
          videoBytes += file.size;
        } else {
          photoBytes += file.size;
        }
      }

      // Upload all files to R2
      for (const file of validFiles) {
        const rawFileName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const prefix = `${authorInput.handle}_`;
        const cleanFileName = rawFileName.startsWith(prefix) ? rawFileName.slice(prefix.length) : rawFileName;
        const r2Key = `${authorInput.handle}/${cleanFileName}`;
        const fileArrayBuffer = await file.arrayBuffer();
        await env.BUCKET.put(r2Key, fileArrayBuffer, {
          httpMetadata: { contentType: contentTypeForFilename(file.name, file.type || 'image/jpeg') }
        });
        r2Keys.push(r2Key);
      }
      await addStorageBytes(incomingBytes);
    }

    // AI classification disabled: all uploads are published directly by default.
    const publishedValue = 1;

    const r2KeysString = r2Keys.join(',');
    const { photoCount, videoCount } = classifyMediaKeys(r2KeysString);

    // Normalize timestamp to YYYY-MM-DD HH:MM:SS
    const normalizedCreatedAt = createdAt
      ? (new Date(createdAt).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ''))
      : null;

    // Stage 1: Insert into D1 with published = 0 (unapproved until tags are written)
    const insertQuery = `
      INSERT INTO images (title, r2_keys, author, author_display_name, author_url, post_url, description, published, photo_bytes, video_bytes, photo_count, video_count, media_count_version${normalizedCreatedAt ? ', created_at' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 1${normalizedCreatedAt ? ', ?' : ''})
      RETURNING id
    `;
    const bindParams = [
      title || `@${authorInput.handle} 推文`,
      r2KeysString,
      authorInput.handle,
      authorInput.displayName,
      authorUrl || `https://x.com/${authorInput.handle}`,
      postUrl || '',
      description || '',
      photoBytes,
      videoBytes,
      photoCount,
      videoCount
    ];
    if (normalizedCreatedAt) {
      bindParams.push(normalizedCreatedAt);
    }
    const imageResult = await env.DB.prepare(insertQuery)
      .bind(...bindParams)
      .first();

    if (!imageResult?.id) throw new Error('Failed to insert post record into D1');
    const autoTags = generateAutoTags(authorInput.handle, description);

    // Stage 2: Atomically publish and bump directory version, update last_crawled_at
    try {
      await env.DB.batch([
        ...createImageTagStatements(env.DB, Number(imageResult.id), autoTags),
        env.DB.prepare('UPDATE images SET published = 1 WHERE id = ?').bind(imageResult?.id),
        createBumpDirectoryVersionStmt(env.DB),
        env.DB.prepare("UPDATE crawl_accounts SET last_crawled_at = strftime('%Y-%m-%d %H:%M:%S', 'now') WHERE lower(username) = ?").bind(authorInput.handle.toLowerCase()),
      ]);
    } catch (error) {
      // A leftover unpublished row would make every retry skip this post_url.
      await env.DB.prepare('DELETE FROM images WHERE id = ? AND published = 0').bind(imageResult.id).run();
      throw error;
    }

    return new Response(JSON.stringify({ 
      success: true, 
      imageId: imageResult?.id,
      r2Keys 
    }), {
      headers: { 'Content-Type': 'application/json' }
    });
  } catch (error: any) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }
};
