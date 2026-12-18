const path = require('path');
const webpack = require('webpack');

module.exports = {
  mode: 'production',
  entry: './src/main.js',
  output: {
    filename: 'bundle.js',
    path: path.resolve(__dirname),
  },
  resolve: {
    fallback: {
      buffer: require.resolve('buffer/'),
      crypto: require.resolve('crypto-browserify'),
      stream: require.resolve('stream-browserify'),
      path: require.resolve('path-browserify'),
      os: require.resolve('os-browserify/browser'),
      events: require.resolve('events/'),
      util: require.resolve('util/'),
      vm: require.resolve('vm-browserify'),
      assert: false,
      constants: false,
      fs: false,
      net: false,
      tls: false,
      module: false,
      url: false,
    },
    alias: {
      'node-localstorage': false,
    },
  },
  plugins: [
    new webpack.ProvidePlugin({
      Buffer: ['buffer', 'Buffer'],
      process: 'process/browser',
    }),
  ],
  performance: { hints: false },
};
