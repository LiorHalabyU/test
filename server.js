require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const cookieParser = require('cookie-parser');

const { PORT, MONGO_URI, CORS_ORIGINS } = require('./config/env');
const securityHeaders = require('./middleware/securityHeaders');
const { apiRateLimiter } = require('./middleware/rateLimit');
const { notFoundHandler, errorHandler } = require('./middleware/errorHandler');
const routes = require('./routes');

const app = express();
app.disable('x-powered-by');
app.use(securityHeaders);

app.use(
  cors({
    origin: (origin, callback) => {
      // Allow non-browser tools (e.g. curl/Postman) with no Origin header, or whitelisted origins
      if (!origin || CORS_ORIGINS.includes(origin)) {
        return callback(null, true);
      }
      const err = new Error('Origin not allowed by CORS');
      err.statusCode = 403;
      return callback(err);
    },
    credentials: true
  })
);

app.use(cookieParser());
app.use(express.json({ limit: '256kb' }));
app.use('/api', apiRateLimiter);

app.use('/', routes);
app.use(notFoundHandler);
app.use(errorHandler);

mongoose
  .connect(MONGO_URI)
  .then(() => {
    console.log('Connected to MongoDB');
    app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
  })
  .catch((err) => {
    console.error('MongoDB connection error:', err);
    process.exit(1);
  });
