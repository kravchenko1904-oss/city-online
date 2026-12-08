'use strict';
/* Бот «Новограда»: /start → кнопка «Играть» (мини-приложение). Работает через вебхук, если есть https-адрес. */
async function api(token, method, body) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) throw new Error(`${method}: ${data.description || res.status}`);
  return data.result;
}

const HELP = [
  'Новоград — онлайн-город, который строят игроки 🏙',
  '',
  '• Бегай и катайся на машинах по городу',
  '• Работай курьером на складе доставки — получай деньги',
  '• Покупай участки и строй дома, магазины, кафе и офисы',
  '• Бизнесы приносят доход каждые 5 минут — не забывай собирать',
  '• Общайся с другими жителями в чате',
].join('\n');

async function startBot({ token, webAppUrl, webhook }) {
  const me = await api(token, 'getMe');
  console.log(`Бот @${me.username} запущен`);
  const https = /^https:\/\//.test(webAppUrl);
  if (https) {
    await api(token, 'setChatMenuButton', { menu_button: { type: 'web_app', text: 'Играть', web_app: { url: webAppUrl } } }).catch((e) => console.warn(e.message));
  }
  await api(token, 'setMyCommands', { commands: [{ command: 'start', description: 'Открыть город' }, { command: 'help', description: 'Как играть' }] }).catch(() => {});
  const send = (chat, text, extra) => api(token, 'sendMessage', { chat_id: chat, text, ...extra }).catch((e) => console.warn(e.message));

  async function handleUpdate(u) {
    const m = u.message;
    if (!m || !m.text || !m.chat) return;
    const cmd = m.text.trim().split(/\s+/)[0];
    if (cmd.startsWith('/help')) return send(m.chat.id, HELP);
    if (cmd.startsWith('/start') || m.chat.type === 'private') {
      const markup = https ? { reply_markup: { inline_keyboard: [[m.chat.type === 'private'
        ? { text: '🏙 Играть', web_app: { url: webAppUrl } }
        : { text: '🏙 Играть', url: `https://t.me/${me.username}?start=go` }]] } } : {};
      return send(m.chat.id, 'Добро пожаловать в Новоград! 🏙\nЗарабатывай, покупай участки и строй свой город вместе с другими игроками.', markup);
    }
  }

  if (https && webhook) {
    try {
      await api(token, 'setWebhook', { url: webhook.url, secret_token: webhook.secret, allowed_updates: ['message'] });
      console.log('Бот работает через вебхук');
      return { username: me.username, handleUpdate };
    } catch (e) { console.warn('Вебхук не установился, перехожу на long polling:', e.message); }
  }
  await api(token, 'deleteWebhook', {}).catch(() => {});
  let offset = 0;
  (async function poll() {
    for (;;) {
      try {
        const ups = await api(token, 'getUpdates', { offset, timeout: 50, allowed_updates: ['message'] });
        for (const u of ups) { offset = u.update_id + 1; await handleUpdate(u).catch((e) => console.error(e)); }
      } catch (e) { console.warn('getUpdates:', e.message); await new Promise((r) => setTimeout(r, 3000)); }
    }
  })();
  return { username: me.username, handleUpdate };
}

module.exports = { startBot };
