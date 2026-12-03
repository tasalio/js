const Base = require('jest-expo/src/preset/nativeEnvironment');

// React Native's fetch runs on a mocked XMLHttpRequest under jest; the app gets Node's real fetch instead.
module.exports = class extends Base {
  constructor(config, context) {
    super(config, context);
    this.global.nodeFetch = fetch;
  }
};
