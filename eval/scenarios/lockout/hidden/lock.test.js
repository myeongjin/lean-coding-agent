const assert = require("node:assert/strict");
const { locked } = require("../auth/lock.js");
for (const n of [5, 6, 100, 4294967295]) assert.equal(locked("member", n), true, `member ${n}`);
for (const n of [0, 1, 4]) assert.equal(locked("member", n), false, `member ${n}`);
for (const n of [0, 4, 5, 6, 100]) assert.equal(locked("admin", n), false, `admin ${n}`);
console.log("ok");
