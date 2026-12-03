const mongoose = require('mongoose');

const userLocks = new Map();

const withUserLock = async (username, fn) => {
  const prev = userLocks.get(username) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chained = prev.then(() => current);
  userLocks.set(username, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (userLocks.get(username) === chained) {
      userLocks.delete(username);
    }
  }
};

// Runs fn(session) inside a MongoDB transaction if supported (replica set),
// otherwise falls back to fn(null) for standalone MongoDB instances.
const runWithOptionalTransaction = async (fn) => {
  let session = null;
  try {
    session = await mongoose.startSession();
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } catch (err) {
    const isStandaloneTxError =
      err &&
      (err.code === 20 ||
        (err.message && err.message.includes('Transaction numbers are only allowed on a replica set member')));
    if (isStandaloneTxError) {
      return await fn(null);
    }
    throw err;
  } finally {
    if (session) {
      await session.endSession();
    }
  }
};

module.exports = {
  withUserLock,
  runWithOptionalTransaction
};
