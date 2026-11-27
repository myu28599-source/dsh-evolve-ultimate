// Probe: node version + node:sqlite FTS5 availability + basic FTS5 query
const out = { node: process.versions.node, electron: process.versions.electron ?? null, abi: process.versions.modules };
try {
  const s = require('node:sqlite');
  const db = new s.DatabaseSync(':memory:');
  const v = db.prepare("select sqlite_version() as v").get();
  let fts5 = null;
  try { fts5 = db.prepare("select sqlite_compileoption_used('ENABLE_FTS5') as x").get().x; } catch (e) { fts5 = 'ERR:' + e.message; }
  out.sqlite = v.v;
  out.fts5_compileoption = fts5;
  try {
    db.exec("create virtual table t using fts5(body, tokenize='unicode61 remove_diacritics 2')");
    db.exec("insert into t(body) values ('中文 分词 焊接 记忆 检索')");
    const hit = db.prepare("select body from t where t match ?").all('"记忆"');
    out.fts5_ok = true;
    out.fts5_hit = hit.length;
    // jieba-free baseline: unicode61 on Chinese is useless (whole run is one token) --> prove it
    const whole = db.prepare("select count(*) as c from t where t match ?").get('记忆');
    out.fts5_whole_word_hit = whole.c;
  } catch (e) {
    out.fts5_ok = false;
    out.fts5_error = e.message;
  }
  try {
    db.exec("create virtual table tri using fts5(body, tokenize='trigram')");
    out.trigram_ok = true;
  } catch (e) { out.trigram_ok = false; out.trigram_error = e.message; }
  db.close();
} catch (e) {
  out.node_sqlite_error = e.message;
}
console.log(JSON.stringify(out, null, 2));
