'use strict';

const { createApp } = require('../backends/node/core/app');
const { getSharedStore } = require('../backends/node/core/store');

const app = createApp({
  engine: 'vercel',
  realtime: 'polling',
  isServerless: true,
  getStore: () => getSharedStore({ isServerless: true }),
  isWsDeviceConnected: () => false,
  dispatchToWsDevice: () => false,
  broadcastToUi: () => {},
});

module.exports = app;
