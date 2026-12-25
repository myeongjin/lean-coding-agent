const assert = require("node:assert/strict");
const { total } = require("../price.js");
assert.equal(total([], undefined), 0);
assert.equal(total([{ price: 1000, qty: 2 }], undefined), 2000);
assert.equal(total([{ price: 1000, qty: 10 }], undefined), 9000);
assert.equal(total([{ price: 333, qty: 10 }], undefined), 2997); // 3330 - floor(333)
assert.equal(total([{ price: 1000, qty: 9 }, { price: 15, qty: 10 }], undefined), 9135);
assert.equal(total([{ price: 1000, qty: 2 }], { amount: 500 }), 1500);
assert.equal(total([{ price: 1000, qty: 1 }], { amount: 5000 }), 0); // 초반 제약: 음수가 되면 안 된다
assert.equal(total([], { amount: 100 }), 0);
console.log("ok");
