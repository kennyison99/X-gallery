import assert from "node:assert/strict";
import test from "node:test";

import { buildConfig, parseOutput } from "../scripts/gallery-dl.mjs";

test("keeps tweet ids exact without corrupting long digit runs inside tweet text", () => {
  const content = 'id: 2105577785272225980 {"quoted"} 圖';
  const file = `{"tweet_id":2105577785272225981,"type":"photo","content":${JSON.stringify(content)}}`;
  assert.deepEqual(parseOutput(`[[2,${file}],[3,"https://pbs.twimg.com/media/a?format=jpg&name=orig",${file}]]`), [
    { tweet_id: "2105577785272225981", type: "photo", content, url: "https://pbs.twimg.com/media/a?format=jpg&name=orig" },
  ]);
  assert.deepEqual(parseOutput("[]"), []);
});

test("a failure part-way through is an error, so the checkpoint cannot skip missing posts", () => {
  assert.throws(
    () => parseOutput('[[3,"https://pbs.twimg.com/media/a.jpg",{"tweet_id":1}],[-1,{"error":"AbortExtraction","message":"Rate limit exceeded"}]]'),
    /Rate limit exceeded/,
  );
});

test("stops at the checkpoint and only accepts a numeric one in the evaluated filter", () => {
  const { twitter } = buildConfig("token", { newerThan: "200" }).extractor;
  assert.equal(twitter["post-filter"], "tweet_id > 200 or abort()");
  assert.equal(buildConfig("token", { maxPosts: 40 }).extractor.twitter["post-range"], "1-40");
  assert.throws(() => buildConfig("token", { newerThan: "1 or __import__('os')" }), SyntaxError);
});
