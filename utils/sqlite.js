const { DatabaseSync } = require('node:sqlite');

// Keep the database layer's callback API while using Node's bundled SQLite.
function complete(callback, operation, context) {
  let result;
  try {
    result = operation();
  } catch (error) {
    if (!callback) {
      throw error;
    }
    queueMicrotask(() => callback.call(context, error));
    return;
  }
  if (callback) {
    queueMicrotask(() => callback.call(context, null, result));
  }
}

function argumentsFor(values) {
  const args = [...values];
  const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined;
  const params = Array.isArray(args[0]) ? args[0] : args;
  return { callback, params: params.map((value) => value === undefined ? null : value) };
}

class Database {
  constructor(filename, mode, callback) {
    if (typeof mode === 'function') {
      callback = mode;
      mode = undefined;
    }
    complete(callback, () => {
      this.connection = new DatabaseSync(filename, {
        readOnly: mode === 1,
        enableForeignKeyConstraints: true
      });
      this.connection.exec('PRAGMA busy_timeout = 5000');
    }, this);
  }

  serialize(callback) {
    // Statements execute synchronously; callbacks retain their asynchronous API.
    callback();
    return this;
  }

  configure(name, value) {
    if (name !== 'busyTimeout' || !Number.isSafeInteger(value) || value < 0) {
      throw new Error('Unsupported SQLite configuration');
    }
    this.connection.exec(`PRAGMA busy_timeout = ${value}`);
  }

  exec(sql, callback) {
    complete(callback, () => this.connection.exec(sql), this);
    return this;
  }

  run(sql, ...values) {
    const { callback, params } = argumentsFor(values);
    const context = {};
    complete(callback, () => {
      const result = this.connection.prepare(sql).run(...params);
      context.changes = Number(result.changes);
      context.lastID = Number(result.lastInsertRowid);
    }, context);
    return this;
  }

  get(sql, ...values) {
    const { callback, params } = argumentsFor(values);
    complete(callback, () => {
      const row = this.connection.prepare(sql).get(...params);
      return row ? { ...row } : undefined;
    }, this);
    return this;
  }

  all(sql, ...values) {
    const { callback, params } = argumentsFor(values);
    complete(callback, () => this.connection.prepare(sql).all(...params).map((row) => ({ ...row })), this);
    return this;
  }

  prepare(sql) {
    let active = true;
    const database = this;
    return {
      run(...values) {
        if (!active) {
          throw new Error('Statement has been finalized');
        }
        database.run(sql, ...values);
        return this;
      },
      finalize() {
        active = false;
      }
    };
  }

  close(callback) {
    complete(callback, () => this.connection.close(), this);
  }
}

module.exports = {
  Database,
  OPEN_READONLY: 1,
  OPEN_READWRITE: 2,
  OPEN_CREATE: 4
};
