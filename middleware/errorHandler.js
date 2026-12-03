const { isProduction } = require('../config/env');

const notFoundHandler = (req, res) => {
  res.status(404).json({ success: false, message: 'Endpoint not found.' });
};

const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, message: 'Invalid JSON request body.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, message: 'Request payload too large.' });
  }
  if (err && err.name === 'CastError') {
    return res.status(400).json({ success: false, message: 'Invalid identifier format.' });
  }
  if (err && err.name === 'ValidationError') {
    return res.status(400).json({ success: false, message: 'Validation failed.' });
  }
  if (err && err.code === 11000) {
    return res.status(409).json({ success: false, message: 'A conflicting record already exists.' });
  }

  const statusCode = err && err.statusCode ? err.statusCode : 500;
  if (statusCode >= 500) {
    console.error('[API Error]', err);
  }

  const message =
    statusCode < 500
      ? err.message
      : (isProduction ? 'An internal server error occurred.' : (err.message || 'Internal server error.'));

  res.status(statusCode).json({ success: false, message });
};

module.exports = {
  notFoundHandler,
  errorHandler
};
