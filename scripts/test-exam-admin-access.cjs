const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { prisma } = require('../dist/lib/prisma');
const { signAuthToken } = require('../dist/lib/authToken');
const { createExamRouter } = require('../dist/routes/exam');

test('exam endpoints require a signed admin identity on both API mounts', async () => {
  const original = prisma.userAccount.findUnique;
  prisma.userAccount.findUnique = async ({ where }) => ({ id: where.id, username: 'test', role: where.id === 1n ? 'ADMIN' : 'USER' });
  const app = express();
  app.use(express.json());
  app.use('/exam', createExamRouter());
  app.use('/api/exam', createExamRouter());
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ message: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const mount of ['/exam', '/api/exam']) {
      for (const endpoint of ['/list?userId=1', '/study/n2', '/practice/N2', '/N2/202607', '/history']) {
        assert.equal((await fetch(base + mount + endpoint)).status, 401);
        assert.equal((await fetch(base + mount + endpoint, { headers: { Authorization: `Bearer ${signAuthToken({ userId: 2 })}` } })).status, 403);
      }
      for (const endpoint of ['/submit', '/question-explanation', '/passage-explanation', '/passage-vocab']) {
        assert.equal((await fetch(base + mount + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${signAuthToken({ userId: 2 })}` }, body: JSON.stringify({ userId: 1 }) })).status, 403);
      }
      const response = await fetch(base + mount + '/verify-code', { method: 'POST', headers: { Authorization: `Bearer ${signAuthToken({ userId: 1 })}` } });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).allowed, false); // The admin reached the existing body validation.
    }
  } finally {
    prisma.userAccount.findUnique = original;
    await new Promise(resolve => server.close(resolve));
  }
});
