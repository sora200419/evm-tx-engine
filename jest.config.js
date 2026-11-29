module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/test"],
  testRegex: "\\.spec\\.ts$",
  transform: { "^.+\\.ts$": "ts-jest" },
  testTimeout: 60_000,
  globalSetup: "<rootDir>/test/global-setup.js",
};
