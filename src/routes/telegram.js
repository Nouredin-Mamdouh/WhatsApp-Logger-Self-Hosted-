// Telegram link page + login endpoints. Mounted instead of status.js when
// LOGGER_TYPE=telegram. The user enters their own phone, the code Telegram
// sends, and (if set) their 2FA password — all posted from their browser to
// their own server. Protected by the same cookie auth as everything else.
const express = require('express');
const { checkAuth } = require('../auth');
const tg = require('../telegram');
const { getStats } = require('../cache');

const router = express.Router();
router.use(checkAuth);
router.use(express.urlencoded({ extended: false }));
router.use(express.json());

function page(body) {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Telegram Logger</title>
<style>
  body{font-family:system-ui,Segoe UI,Roboto,sans-serif;background:#0e1621;color:#e9eef3;margin:0;padding:24px;}
  .card{max-width:440px;margin:6vh auto;background:#17212b;border-radius:16px;padding:26px 24px;box-shadow:0 10px 40px rgba(0,0,0,.4);}
  h1{font-size:20px;margin:0 0 4px;display:flex;align-items:center;gap:8px}
  .sub{opacity:.7;font-size:13px;margin-bottom:18px}
  label{display:block;font-size:13px;opacity:.85;margin:14px 0 5px}
  input{width:100%;box-sizing:border-box;background:#0e1621;border:1px solid #27333f;border-radius:10px;padding:11px 12px;color:#fff;font-size:15px}
  input:focus{outline:none;border-color:#3390ec}
  button{width:100%;margin-top:16px;background:#3390ec;border:0;color:#fff;font-size:15px;font-weight:600;padding:12px;border-radius:10px;cursor:pointer}
  button.secondary{background:#27333f}
  .row{display:flex;gap:10px}.row button{margin-top:0}
  .msg{margin-top:14px;font-size:13px;min-height:18px}
  .ok{color:#64d36b}.err{color:#ff6b6b}
  a{color:#3390ec;text-decoration:none}
  .links{margin-top:18px;font-size:13px;display:flex;gap:16px;flex-wrap:wrap}
  .dot{width:9px;height:9px;border-radius:50%;display:inline-block;margin-right:4px}
</style></head><body><div class="card">${body}</div>
<script>
async function post(url, data){const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data||{})});let j={};try{j=await r.json()}catch(e){}if(!r.ok)throw new Error(j.error||('HTTP '+r.status));return j;}
function show(id){['stepPhone','stepCode','stepPwd'].forEach(s=>{var el=document.getElementById(s);if(el)el.style.display=s===id?'block':'none';});}
async function sendPhone(){var m=document.getElementById('m');m.textContent='Sending code…';m.className='msg';try{await post('/tg/phone',{phone:document.getElementById('phone').value});m.textContent='Code sent on Telegram.';m.className='msg ok';show('stepCode');}catch(e){m.textContent=e.message;m.className='msg err';}}
async function sendCode(){var m=document.getElementById('m');m.textContent='Checking…';m.className='msg';try{var j=await post('/tg/code',{code:document.getElementById('code').value});if(j.status==='password'){m.textContent='Two-step password needed.';m.className='msg';show('stepPwd');}else{location.reload();}}catch(e){m.textContent=e.message;m.className='msg err';}}
async function sendPwd(){var m=document.getElementById('m');m.textContent='Checking…';m.className='msg';try{await post('/tg/password',{password:document.getElementById('pwd').value});location.reload();}catch(e){m.textContent=e.message;m.className='msg err';}}
async function relink(){if(!confirm('Unlink Telegram and start over?'))return;await post('/relog',{});location.reload();}
async function resync(){var m=document.getElementById('m');m.textContent='Re-loading chats…';try{await post('/resync-contacts',{});m.textContent='Done.';m.className='msg ok';}catch(e){m.textContent=e.message;m.className='msg err';}}
</script></body></html>`;
}

router.get('/', (req, res) => {
    const st = tg.tgLoginState();
    if (st.connected) {
        return res.send(page(`
      <h1>✈️ Telegram Logger</h1>
      <div class="sub"><span class="dot" style="background:#64d36b"></span>Connected${st.me ? ' as <b>' + st.me + '</b>' : ''} — saving to Firestore in real time.</div>
      <div class="row"><button class="secondary" onclick="resync()">Reload chats</button><button class="secondary" onclick="relink()">Unlink</button></div>
      <div class="msg" id="m"></div>
      <div class="links"><a href="/logs">Server logs</a><a href="/health">Health</a></div>`));
    }
    if (!st.configured) {
        return res.send(page(`<h1>✈️ Telegram Logger</h1>
      <div class="sub err">TG_API_ID / TG_API_HASH are not set on the server. Add them in Render → Environment (get them free at my.telegram.org), then reload.</div>
      <div class="links"><a href="/logs">Server logs</a></div>`));
    }
    return res.send(page(`
    <h1>✈️ Link Telegram</h1>
    <div class="sub">Enter your phone number. Telegram sends a login code to your app.</div>
    <div id="stepPhone">
      <label>Phone number (international)</label>
      <input id="phone" placeholder="+60123456789" autocomplete="tel">
      <button onclick="sendPhone()">Send code</button>
    </div>
    <div id="stepCode" style="display:none">
      <label>Login code (from Telegram)</label>
      <input id="code" inputmode="numeric" placeholder="12345">
      <button onclick="sendCode()">Verify</button>
    </div>
    <div id="stepPwd" style="display:none">
      <label>Two-step verification password</label>
      <input id="pwd" type="password" placeholder="your 2FA password">
      <button onclick="sendPwd()">Submit</button>
    </div>
    <div class="msg" id="m"></div>
    <div class="links"><a href="/logs">Server logs</a></div>`));
});

router.get('/health', (req, res) => res.json({ ok: true, connected: tg.getIsConnected(), stats: getStats() }));

router.post('/tg/phone', async (req, res) => {
    try { res.json(await tg.tgStartLogin(req.body.phone)); }
    catch (e) { res.status(400).json({ error: e.errorMessage || e.message }); }
});
router.post('/tg/code', async (req, res) => {
    try { res.json(await tg.tgSubmitCode(req.body.code)); }
    catch (e) { res.status(400).json({ error: e.errorMessage || e.message }); }
});
router.post('/tg/password', async (req, res) => {
    try { res.json(await tg.tgSubmitPassword(req.body.password)); }
    catch (e) { res.status(400).json({ error: e.errorMessage || e.message }); }
});
router.post('/relog', async (req, res) => { try { await tg.relog(); res.json({ ok: true }); } catch (e) { res.status(500).json({ error: e.message }); } });
router.post('/resync-contacts', async (req, res) => { try { res.json(await tg.resyncContacts()); } catch (e) { res.status(500).json({ error: e.message }); } });

module.exports = router;
