// pm2 entry for cf-web (ecosystem.config.cjs). The app is services/web/server.js.
import { runWebServer } from './server.js';

runWebServer();
