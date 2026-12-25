import cors from 'cors';
import express, { Application } from 'express';
import globalErrorHandler from './middlewares/globalErrorhandler';
import notFound from './middlewares/notFound';
import router from './routes';
import cookieParser from 'cookie-parser';
import config from './config';
import { jsonReplacer } from './utils/jsonReplacer';
import { apiRateLimit } from './middlewares/apiRateLimit';

const app: Application = express();
app.set('json replacer', jsonReplacer);
app.set('trust proxy', config.trust_proxy);

//parsers
app.use(express.json());
app.use(cors({ origin: config.cors_origins, credentials: true }));
app.use(cookieParser());

// application routes
// ADR 0119: the general per-person and per-IP limit, before any route.
app.use('/api/v1', apiRateLimit, router);

app.get('/', (req, res) => {
  res.status(200).json({
    message: 'Welcome to the API Service',
  });
});

//Not Found
app.use(notFound);

app.use(globalErrorHandler);

export default app;
