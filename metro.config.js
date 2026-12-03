const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * @type {import('@react-native/metro-config').MetroConfig}
 */
const config = {
  resolver: {
    // Reference checkouts and internal handoff files are not application inputs.
    blockList: /[\\/]\.inner[\\/]/,
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
