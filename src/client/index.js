export {
  createDiscoveryClient,
  startServiceDiscovery,
  fetchDiscoveryCatalog,
} from './discovery.js';

export {
  createServiceTokenSource,
  authRequirementOf,
  generateServiceKeyPair,
} from './serviceToken.js';

export { createTokenVerifier, verifyAccessToken } from './verifyToken.js';

export { scopeAllows, scopeInstances } from './scopeAllows.js';

export { createApiClient, ApiError, describeApiError } from './http.js';

export { ConfigError, resolveConfig as resolveClientConfig, defaultConfigPath } from './config.js';

export {
  isPushSupported,
  registerPushServiceWorker,
  subscribeToPush,
  unsubscribeFromPush,
  serializePushSubscription,
  urlBase64ToUint8Array,
} from './push.js';

export { emitNotificationEvent, sendWebPushNotification, sendRelayEmail } from './notify.js';
