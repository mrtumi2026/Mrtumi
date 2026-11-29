const test = require('node:test');
const assert = require('node:assert');
const { describeAction, describeChanges, describeRow } = require('../src/utils/auditDescribe');

test('audit actions are written in words, and an unknown action keeps its code', () => {
  assert.match(describeAction('order.status.confirmed'), /অর্ডারের অবস্থা/);
  assert.match(describeAction('admin.module./admin/bonuses/delete/:id'), /বোনাস/);
  assert.match(describeAction('coupon.create'), /কুপন — তৈরি/);
  assert.match(describeAction('admin.legacy.finance.manage.mutation'), /হিসাব/);
  assert.strictEqual(describeAction('something.nobody.mapped'), 'something.nobody.mapped');
  assert.strictEqual(describeAction('constructor.toString'), 'constructor.toString');
});

test('audit changes show old and new values and never a secret', () => {
  assert.deepStrictEqual(describeChanges('{"status":"pending"}', '{"status":"confirmed","requestKey":"x"}'), ['অবস্থা: pending → confirmed']);
  assert.deepStrictEqual(describeChanges(null, '{"amountPaisa":10050}'), ['টাকা: ৳100.5']);
  const lines = describeChanges(null, '{"password":"hunter2","config":{"api_key":"abc123"}}').join('\n');
  assert.ok(!lines.includes('hunter2') && !lines.includes('abc123'));
  assert.deepStrictEqual(describeChanges('not json', null), []);
  assert.match(describeRow({ actor_type: 'vendor', actor_id: 3, actor_name: 'Shop', action: 'x', entity_type: 'product', entity_id: '5' }).entityText, /পণ্য #5/);
});
