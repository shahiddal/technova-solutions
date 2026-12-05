// Database-name guard for tests that write to MongoDB.
// The name is read from the URI text BEFORE any connection is made, so a
// misconfigured TEST_MONGO_URI (e.g. the production one) is never connected to.

// mongodb://[user:pass@]host[:port][,host2...]/<database>[?options]
const URI_DATABASE = /^mongodb(?:\+srv)?:\/\/[^/?#]+\/([^?#]*)/;

// Database name in the URI, or "" if there is none
const databaseNameFromUri = (uri) => {
  const match = typeof uri === "string" ? URI_DATABASE.exec(uri) : null;
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return "";
  }
};

// Returns the database name, or throws unless it ends in "_test"
const assertTestDatabaseUri = (uri) => {
  const name = databaseNameFromUri(uri);

  if (!/^[A-Za-z0-9_-]+_test$/.test(name)) {
    throw new Error(
      `refusing to run against database "${name || "(none)"}": TEST_MONGO_URI must name a database ending in "_test"`
    );
  }
  return name;
};

module.exports = { databaseNameFromUri, assertTestDatabaseUri };
