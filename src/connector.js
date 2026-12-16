// Picks the logger engine for this service. Same codebase, different account:
//   (unset)            -> WhatsApp     (SOURCE_ID also unset  = the original account)
//   LOGGER_TYPE=telegram -> Telegram
// Set SOURCE_ID per service so each account's Firestore data stays separate.
const mod = process.env.LOGGER_TYPE === 'telegram' ? require('./telegram') : require('./whatsapp');
if (!mod.start) mod.start = mod.startWhatsApp;
if (!mod.startWhatsApp) mod.startWhatsApp = mod.start;
module.exports = mod;
