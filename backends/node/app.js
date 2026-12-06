'use strict';

// Explicit express import satisfies @vercel/express and @vercel/backends entrypoint detection.
const express = require('express');
const { createApp } = require('./core/app');
const { getSharedStore } = require('./core/store');

if (typeof express !== 'function') {
  throw new Error('express dependency failed to load');
}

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
