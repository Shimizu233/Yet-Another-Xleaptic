module.exports = {
  preset: '@react-native/jest-preset',
  // RN's default ignore rule does not recognise pnpm's node_modules/.pnpm layout.
  transformIgnorePatterns: [],
  testPathIgnorePatterns: ['\\.inner', '/node_modules/'],
};
