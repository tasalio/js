module.exports = {
  preset: 'jest-expo',
  testEnvironment: './env.js',
  // one expo-router for the app and the SDK, as in an app with a single install
  moduleNameMapper: { '^expo-router$': require.resolve('expo-router') },
  transformIgnorePatterns: ['node_modules/(?!(\\.pnpm/[^/]+/node_modules/)?((jest-)?react-native|@react-native(-community)?|expo(nent)?|@expo(nent)?/.*|expo-router|standard-navigation|@tasalio))'],
};
