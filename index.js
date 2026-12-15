'use strict';

require('dotenv').config();

const path = require('node:path');
const express = require('express');
const pairRouter = require('./pair');
const adminRouter = require('./admin');

const app = express();
const PORT = Number(process.env.PORT) || 8000;

app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));
app.use(express.urlencoded({ extended: false, limit: '16kb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.get('/healthz', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'SHAVIYA Session Generator' });
});

app.use('/code', pairRouter);

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});
app.use('/admin', adminRouter);

app.get('/pair', (req, res) => {
  res.sendFile(path.join(__dirname, 'pair.html'));
});

app.get('/qr', (req, res) => {
  res.sendFile(path.join(__dirname, 'pair.html'));
});

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'main.html'));
});

app.use((req, res) => {
  res.status(404).json({ error: 'Page not found.' });
});

app.use((error, req, res, next) => {
  console.error('[HTTP]', error.message);
  if (res.headersSent) return next(error);
  res.status(500).json({ error: 'An unexpected server error occurred.' });
});

if (require.main === module) {
  app.listen(PORT, '0.0.0.0', () => {
    console.log('SHAVIYA Session Generator running on port ' + PORT);
  });
}

module.exports = app;
