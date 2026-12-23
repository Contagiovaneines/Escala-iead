const webpush = require('web-push');

// O endereço vem do navegador da pessoa; aceitar só os serviços oficiais impede usar o servidor para acessar outros lugares.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];

function readSubscription(value) {
  const endpoint = String(value?.endpoint || '');
  const p256dh = String(value?.keys?.p256dh || '');
  const auth = String(value?.keys?.auth || '');
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || endpoint.length > 1000 || !PUSH_HOSTS.some(host => host.test(url.hostname))) return null;
  if (!/^[A-Za-z0-9_-]{80,100}=*$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,40}=*$/.test(auth)) return null;
  return { endpoint, keys: { p256dh, auth } };
}

const push = {
  createKeys: () => webpush.generateVAPIDKeys(),
  readSubscription,
  // Devolve true se o aparelho não recebe mais avisos e deve ser esquecido.
  async send(subscription, { ttl = 24 * 60 * 60, ...message }, keys) {
    const site = process.env.VERCEL_PROJECT_PRODUCTION_URL || 'escala.example.com';
    try {
      await webpush.sendNotification(subscription, JSON.stringify(message), { vapidDetails: { subject: `https://${site}`, ...keys }, TTL: ttl, urgency: 'high', timeout: 5000 });
      return false;
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) return true;
      console.error('Falha ao enviar notificação:', error.statusCode || error.message);
      return false;
    }
  },
};

module.exports = push;
