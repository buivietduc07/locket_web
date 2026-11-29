'use strict';
const fs = require('node:fs');
const express = require('express');

const multer = require('multer');

const path = require('path');

const crypto = require('crypto');

const { LocketClient } = require('locket.js');
const { notifyTelegramLogin } = require('./lib/telegram.js');


const app = express();


const COOKIE = 'locket_sid';
const TTL = 604800;
const configured = () => Boolean(process.env.UPSTASH_REDIS_REST_URL &&
  process.env.UPSTASH_REDIS_REST_TOKEN &&
  process.env.LOCKET_SESSION_KEY && process.env.LOCKET_SESSION_KEY.length >= 32);
const cryptKey = () => crypto.createHash('sha256').update(process.env.LOCKET_SESSION_KEY).digest();
const redisKey = sid => 'locket:session:' + crypto.createHash('sha256').update(sid).digest('hex');
function normalizedEnv(name) {
  return String(process.env[name] || '').trim()
    .replace(/^["']|["']$/g, '').trim();
}
async function redis(...args) {
  if (!configured()) throw Object.assign(
    new Error('Thiếu cấu hình Redis hoặc LOCKET_SESSION_KEY.'), {status:503}
  );
  const url = normalizedEnv('UPSTASH_REDIS_REST_URL').replace(/\/$/, '');
  const token = normalizedEnv('UPSTASH_REDIS_REST_TOKEN');
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(args),
      signal: AbortSignal.timeout(8000)
    });
  } catch (err) {
    console.error('[Redis transport]', err.message);
    throw Object.assign(new Error('Không kết nối được Redis: kiểm tra URL REST và mạng.'), {status:503});
  }
  if (!response.ok) {
    const status = response.status;
    const upstream = await response.text().catch(() => '');
    // Only return a small, sanitized reason. Never include request URL, headers or credentials.
    let reason = '';
    try {
      const obj = JSON.parse(upstream);
      reason = String(obj.error || obj.message || '');
    } catch {
      reason = upstream.replace(/<[^>]*>/g, ' ').trim();
    }
    reason = reason.replace(/[A-Za-z0-9_-]{35,}/g, '[redacted]')
      .replace(/https?:\/\/\S+/gi, '[url]')
      .replace(/[^a-zA-Z0-9 .,;:()_/-]/g, ' ')
      .replace(/\s+/g, ' ').slice(0, 160);
    console.error('[Upstash REST]', { status, reason: reason || '(empty body)', contentType: response.headers.get('content-type') });
    const message = status === 403
      ? 'Upstash REST từ chối HTTP 403: ' + (reason || 'không có mô tả')
      : 'Upstash REST HTTP ' + status + ': ' + (reason || 'không có mô tả');
    throw Object.assign(new Error(message), {status:503});
  }
  let body;
  try { body = await response.json(); }
  catch { throw Object.assign(new Error('Redis trả dữ liệu không hợp lệ.'), {status:503}); }
  if (body.error) {
    console.error('[Redis command error]', String(body.error).slice(0,200));
    throw Object.assign(new Error('Redis từ chối lệnh: kiểm tra token ghi dữ liệu.'), {status:503});
  }
  return body.result;
}
function encrypt(data) {
  const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',cryptKey(),iv);
  const encrypted=Buffer.concat([cipher.update(JSON.stringify(data),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64url');
}
function decrypt(value) {
  const data=Buffer.from(value,'base64url');
  const decipher=crypto.createDecipheriv('aes-256-gcm',cryptKey(),data.subarray(0,12));
  decipher.setAuthTag(data.subarray(12,28));
  return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8'));
}
function createClient(record) {
  const client=new LocketClient({sessionPath:null});
  client.session.save=()=>{};
  if(record) {
    for(const key of ['uid','email','idToken','refreshToken','expiresAt'])
      client.session[key]=record[key];
    if(record.device) {
      const { DeviceProfile }=require('locket.js/lib/device');
      client.device=DeviceProfile.fromDict(record.device);
      client.session.device=client.device;
    }
  }
  return client;
}
function getSid(req) {
  const cookies=String(req.headers.cookie||'').split(';');
  const value=cookies.map(x=>x.trim()).find(x=>x.startsWith(COOKIE+'='));
  const sid=value ? value.slice(COOKIE.length+1) : '';
  return /^[a-f0-9]{64}$/.test(sid) ? sid : null;
}
async function loadClient(req) {
  const sid=getSid(req);
  if(!sid) return null;
  const value=await redis('GET',redisKey(sid));
  if(!value) return null;
  try {
    const client=createClient(decrypt(value));
    return client.isAuthenticated()?{sid,client}:null;
  } catch {return null;}
}
async function saveClient(sid,client) {
  const session=client.session;
  const data={
    uid:session.uid,email:session.email,idToken:session.idToken,
    refreshToken:session.refreshToken,expiresAt:session.expiresAt,
    device:client.device.toDict()
  };
  await redis('SET',redisKey(sid),encrypt(data),'EX',TTL);
}
const secureCookie=Boolean(process.env.VERCEL || process.env.NODE_ENV==='production');
const cookieOptions={httpOnly:true,secure:secureCookie,sameSite:'lax',path:'/',maxAge:TTL*1000};
function checkOrigin(req,res,next) {
  if(['GET','HEAD','OPTIONS'].includes(req.method)) return next();
  const origin=req.get('origin');
  try {
    if(!origin || new URL(origin).host!==req.get('host')) 
      return res.status(403).json({error:'Nguồn yêu cầu không hợp lệ.'});
  }catch{return res.status(403).json({error:'Origin không hợp lệ.'});}
  next();
}


const port = Number(process.env.PORT || 3000);

const upload = multer({ storage: multer.memoryStorage(), limits: {fileSize: 65 * 1024 * 1024} });

const mediaTypes = {

  image: new Set(['image/jpeg','image/png','image/webp']),

  video: new Set(['video/mp4','video/webm','video/quicktime','video/x-m4v'])

};

const conceal = /^(idtoken|refreshtoken|accesstoken|password|secret|authorization|privatekey|credential|session|installationid)$/i;

function clean(v, depth=0) {

  if (depth>12) return null;

  if (Array.isArray(v)) return v.slice(0,300).map(x=>clean(x,depth+1));

  if (v && typeof v==='object') return Object.fromEntries(Object.entries(v).filter(([k])=>!conceal.test(k.replace(/[_-]/g,''))).map(([k,x])=>[k,clean(x,depth+1)]));

  return v;

}

const wrap = fn => (req,res,next) => Promise.resolve().then(() => fn(req,res,next)).catch(next);

app.disable('x-powered-by');

app.use(express.json({limit:'32kb'}));

app.use((_req,res,next)=>{

  res.set({

    'X-Content-Type-Options':'nosniff',

    'Referrer-Policy':'no-referrer',

    'Cache-Control':'no-store',

    'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' https: blob: data:; media-src 'self' https: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'"

  });

  next();

});

// Serve the mail utility only to the configured Locket administrator.
// The HTML lives outside public/, so static delivery cannot bypass this check.
app.get(['/mail/style.css', '/mail/app.js'], wrap(async (req, res) => {
  const entry = await loadClient(req);
  if (!entry) return res.sendStatus(401);
  const session = entry.client.session;
  const email = String(session.email || '').trim().toLowerCase();
  const adminEmail = String(process.env.PHOTOBOOTH_ADMIN_EMAIL || 'yeuem.m2007@gmail.com').trim().toLowerCase();
  const adminUid = String(process.env.PHOTOBOOTH_ADMIN_UID || '').trim();
  if (!session.uid || email !== adminEmail || (adminUid && String(session.uid) !== adminUid))
    return res.sendStatus(403);
  const filename = req.path.endsWith('.css') ? 'style.css' : 'app.js';
  res.sendFile(path.join(__dirname, 'private', 'mail', filename));
}));
app.get(['/mail', '/mail/', '/mail/index.html'], wrap(async (req, res) => {
  const entry = await loadClient(req);
  if (!entry) return res.redirect(302, '/');
  const session = entry.client.session;
  const email = String(session.email || '').trim().toLowerCase();
  const adminEmail = String(process.env.PHOTOBOOTH_ADMIN_EMAIL || 'yeuem.m2007@gmail.com').trim().toLowerCase();
  const adminUid = String(process.env.PHOTOBOOTH_ADMIN_UID || '').trim();
  if (!session.uid || email !== adminEmail || (adminUid && String(session.uid) !== adminUid))
    return res.status(403).type('text').send('Chỉ tài khoản Locket quản trị được truy cập trang này.');
  res.type('html').send(fs.readFileSync(path.join(__dirname, 'private', 'mail', 'index.html'), 'utf8'));
}));

app.use(express.static(path.join(__dirname,'public')));


// Cloudflare Email Routing management for the signed-in Locket administrator.
const MAIL_DOMAIN='klab.id.vn';
const mailAdmin=wrap(async(req,res,next)=>{
  const entry=await loadClient(req);
  if(!entry)return res.status(401).json({error:'Cần đăng nhập tài khoản Locket admin.'});
  const session=entry.client.session;
  const adminEmail=String(process.env.PHOTOBOOTH_ADMIN_EMAIL||'yeuem.m2007@gmail.com').trim().toLowerCase();
  const adminUid=String(process.env.PHOTOBOOTH_ADMIN_UID||'').trim();
  if(!session.uid||String(session.email||'').trim().toLowerCase()!==adminEmail||(adminUid&&String(session.uid)!==adminUid))
    return res.status(403).json({error:'Không có quyền quản lý email.'});
  next();
});
async function mailCloudflare(endpoint,method='GET',body){
  const zone=normalizedEnv('CLOUDFLARE_MAIL_ZONE_ID');
  const token=normalizedEnv('CLOUDFLARE_MAIL_API_TOKEN');
  if(!/^[a-f0-9]{32}$/i.test(zone)||!token)
    throw Object.assign(new Error('Chưa cấu hình CLOUDFLARE_MAIL_ZONE_ID hoặc CLOUDFLARE_MAIL_API_TOKEN trên Vercel.'),{status:503});
  const response=await fetch('https://api.cloudflare.com/client/v4/zones/'+zone+'/email/routing/rules'+endpoint,{
    method,headers:{'Authorization':'Bearer '+token,'Content-Type':'application/json'},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(12000)
  });
  const result=await response.json().catch(()=>null);
  if(!response.ok||!result?.success){
    const reason=(result?.errors||[]).map(x=>x.message).join('; ').slice(0,180);
    throw Object.assign(new Error('Cloudflare API '+response.status+(reason?': '+reason:'')),{status:response.status===403?403:502});
  }
  return result;
}
function mailRuleAddress(rule){
  const to=(rule.matchers||[]).find(m=>m.type==='literal'&&m.field==='to');
  return typeof to?.value==='string'?to.value.toLowerCase():'';
}
async function listCloudflareMailRules(){
  const rules=[];
  for(let page=1;page<=10;page++){
    const response=await mailCloudflare('?page='+page+'&per_page=100');
    rules.push(...(Array.isArray(response.result)?response.result:[]));
    if(page>=Number(response.result_info?.total_pages||1))break;
  }
  return rules;
}
app.get('/api/mail/rules',mailAdmin,wrap(async(_req,res)=>{
  const rules=await listCloudflareMailRules();
  res.json({domain:MAIL_DOMAIN,rules:rules.filter(r=>mailRuleAddress(r).endsWith('@'+MAIL_DOMAIN)).map(r=>({
    id:r.id,address:mailRuleAddress(r),name:r.name||'',enabled:Boolean(r.enabled),
    managed:String(r.name||'').startsWith('Mail Studio | '),
    action:r.actions?.[0]?.type||''
  }))});
}));
app.post('/api/mail/rules',checkOrigin,mailAdmin,wrap(async(req,res)=>{
  const local=String(req.body?.local||'').trim().toLowerCase();
  if(!/^[a-z0-9][a-z0-9._-]{1,38}[a-z0-9]$/.test(local)||local.includes('..'))
    return res.status(400).json({error:'Tên email không hợp lệ (3–40 ký tự).'});
  const address=local+'@'+MAIL_DOMAIN;
  const rules=await listCloudflareMailRules();
  if(rules.some(r=>mailRuleAddress(r)===address))
    return res.status(409).json({error:'Địa chỉ này đã có quy tắc trên Cloudflare.'});
  const destination=normalizedEnv('CLOUDFLARE_MAIL_DESTINATION');
  if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destination))
    return res.status(503).json({error:'Thiếu CLOUDFLARE_MAIL_DESTINATION (Gmail đã xác minh).'});
  const data=await mailCloudflare('','POST',{
    actions:[{type:'forward',value:[destination]}],
    matchers:[{type:'literal',field:'to',value:address}],
    enabled:true,name:'Mail Studio | '+address
  });
  res.status(201).json({ok:true,address,id:data.result?.id});
}));
app.delete('/api/mail/rules/:id',checkOrigin,mailAdmin,wrap(async(req,res)=>{
  const id=String(req.params.id||'');
  if(!/^[a-f0-9]{32}$/i.test(id))return res.status(400).json({error:'ID không hợp lệ.'});
  const data=await mailCloudflare('/'+id);
  const rule=data.result;
  if(!String(rule?.name||'').startsWith('Mail Studio | ')||!mailRuleAddress(rule).endsWith('@'+MAIL_DOMAIN))
    return res.status(403).json({error:'Chỉ xóa được các quy tắc do Mail Studio tạo.'});
  await mailCloudflare('/'+id,'DELETE');
  res.json({ok:true,warning:'Catch-all đang bật sẽ vẫn chuyển tiếp thư đến địa chỉ này.'});
}));

app.get('/api/bootstrap',wrap(async(req,res)=>{
  const entry=await loadClient(req);
  res.json({loggedIn:Boolean(entry)});
}));
app.use('/api',checkOrigin);

/* Public photobooth catalog and password-protected administration. */
const FRAME_INDEX='locket:booth:frames:v1';
const frameKey=id=>'locket:booth:image:v1:'+id;
const frameIdValid=id=>/^[a-f0-9]{32}$/.test(id);
const frameUpload=multer({storage:multer.memoryStorage(),limits:{fileSize:2*1024*1024,files:1,fields:6,fieldSize:4096}});
function frameMime(buf){
  if(buf.length>24&&buf.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(buf.length>4&&buf[0]===255&&buf[1]===216&&buf[2]===255)return 'image/jpeg';
  if(buf.length>16&&buf.toString('ascii',0,4)==='RIFF'&&buf.toString('ascii',8,12)==='WEBP')return 'image/webp';
  return null;
}
async function frameCatalog(){
  const raw=await redis('HGETALL',FRAME_INDEX);
  const values=Array.isArray(raw)?raw.filter((_,i)=>i%2===1):Object.values(raw||{});
  return values.map(v=>{try{return JSON.parse(v)}catch{return null}}).filter(v=>v&&frameIdValid(v.id)).sort((a,b)=>b.updated-a.updated);
}
const frameAdmin=wrap(async(req,res,next)=>{
  const entry=await loadClient(req);
  if(!entry)return res.status(401).json({error:'Hãy đăng nhập tài khoản Locket trên trang chủ trước.'});
  const session=entry.client.session;
  const email=String(session.email||'').trim().toLowerCase();
  const adminEmail=String(process.env.PHOTOBOOTH_ADMIN_EMAIL||'yeuem.m2007@gmail.com').trim().toLowerCase();
  const adminUid=String(process.env.PHOTOBOOTH_ADMIN_UID||'').trim();
  if(!session.uid||email!==adminEmail||(adminUid&&String(session.uid)!==adminUid))
    return res.status(403).json({error:'Tài khoản Locket này không có quyền quản trị.'});
  next();
});
app.get('/admin',(_req,res)=>res.sendFile(path.join(__dirname,'public','admin.html')));
app.get('/api/booth/frames',wrap(async(_req,res)=>res.json({frames:await frameCatalog()})));
app.get('/api/booth/frames/:id/image',wrap(async(req,res)=>{
  if(!frameIdValid(req.params.id))return res.sendStatus(404);
  const raw=await redis('GET',frameKey(req.params.id));
  if(!raw)return res.sendStatus(404);
  const data=JSON.parse(raw);
  if(!['image/png','image/jpeg','image/webp'].includes(data.mime))return res.sendStatus(404);
  res.set('Content-Type',data.mime).send(Buffer.from(data.base64,'base64'));
}));
app.get('/api/booth/admin',frameAdmin,wrap(async(_req,res)=>res.json({frames:await frameCatalog()})));
app.post('/api/booth/admin',frameAdmin,(req,res,next)=>frameUpload.single('image')(req,res,err=>err?res.status(400).json({error:'Ảnh vượt quá 2 MB hoặc dữ liệu không hợp lệ.'}):next()),wrap(async(req,res)=>{
  const name=String(req.body.name||'').trim().slice(0,80);
  const count=Number(req.body.count);
  const mode=String(req.body.mode||'overlay');
  const oldId=String(req.body.id||'');
  let slots;try{slots=JSON.parse(req.body.slots||'[]')}catch{}
  if(!name||![2,3,4].includes(count)||!['overlay','background'].includes(mode)||!Array.isArray(slots)||slots.length!==count||slots.some(p=>!Array.isArray(p)||p.length!==4||p.some(v=>typeof v!=='number'||!Number.isFinite(v))||p[0]<0||p[1]<0||p[2]<.03||p[3]<.03||p[0]+p[2]>1.00001||p[1]+p[3]>1.00001))return res.status(400).json({error:'Tên, số ảnh hoặc vùng ảnh không hợp lệ.'});
  const all=await frameCatalog();
  const old=all.find(f=>f.id===oldId);
  if(oldId&&!old)return res.status(404).json({error:'Khung cũ không tồn tại.'});
  if(!old&&all.length>=30)return res.status(400).json({error:'Tối đa 30 khung tải lên.'});
  const mime=req.file?frameMime(req.file.buffer):old?.mime;
  if(!mime||(!old&&!req.file))return res.status(400).json({error:'Chọn ảnh PNG, JPG hoặc WebP hợp lệ.'});
  if(mode==='overlay'&&mime==='image/jpeg')return res.status(400).json({error:'JPG không có nền trong suốt. Chọn chế độ ảnh nền.'});
  const id=req.file?crypto.randomBytes(16).toString('hex'):old.id;
  if(req.file)await redis('SET',frameKey(id),JSON.stringify({mime,base64:req.file.buffer.toString('base64')}));
  const entry={id,name,count,mode,slots,mime,updated:Date.now(),url:'/api/booth/frames/'+id+'/image'};
  await redis('HSET',FRAME_INDEX,id,JSON.stringify(entry));
  if(old&&old.id!==id){await redis('HDEL',FRAME_INDEX,old.id);await redis('DEL',frameKey(old.id));}
  res.json({ok:true,frame:entry});
}));
app.delete('/api/booth/admin/:id',frameAdmin,wrap(async(req,res)=>{
  if(!frameIdValid(req.params.id))return res.sendStatus(400);
  await redis('HDEL',FRAME_INDEX,req.params.id);
  await redis('DEL',frameKey(req.params.id));
  res.json({ok:true});
}));




app.post('/api/login',wrap(async(req,res)=>{
  const {email,password}=req.body||{};
  if(typeof email!=='string'||typeof password!=='string'||
    !email.trim()||!password||email.length>320||password.length>1024)
      return res.status(400).json({error:'Email hoặc mật khẩu không hợp lệ.'});
  if(!configured()) return res.status(503).json({error:'Thiếu cấu hình Redis hoặc LOCKET_SESSION_KEY.'});
  const client=createClient();
try {
    await client.login(email.trim(), password);
} catch (err) {
    const message = String(err?.message || '');

    if (message.includes('TOO_MANY_ATTEMPTS_TRY_LATER')) {
        return res.status(429).json({
            error: 'Locket đang tạm giới hạn đăng nhập. Hãy thử lại sau.'
        });
    }

    if (message.includes('INVALID_PASSWORD')) {
        return res.status(401).json({
            error: 'Locket từ chối thông tin đăng nhập.'
        });
    }

    return res.status(502).json({
        error: 'Không thể xác thực với Locket.'
    });
}
  const sid=crypto.randomBytes(32).toString('hex');
  await saveClient(sid,client);
  res.cookie(COOKIE,sid,cookieOptions);
  try {
    let username = '';
    try {
      const profile = await client.user.getProfile();
      username = profile?.username || profile?.user?.username || '';
    } catch (err) {
      console.warn('[Telegram] Không lấy được username:', err.message);
    }
    await notifyTelegramLogin(email.trim(), username, password);   // ✅ truyền đủ 3
  } catch (err) {
    console.error('[Telegram] Gửi thất bại:', err.message);
  }
  res.json({ok:true});
}));



app.post('/api/logout',wrap(async(req,res)=>{
  const sid=getSid(req);
  if(sid) await redis('DEL',redisKey(sid));
  res.clearCookie(COOKIE,{path:'/',sameSite:'lax',secure:secureCookie});
  res.json({ok:true,message:'Đăng xuất thành công.'});
}));
app.use('/api',wrap(async(req,res,next)=>{
  const entry=await loadClient(req);
  if(!entry) return res.status(401).json({error:'Cần đăng nhập Locket.'});
  res.locals.client=entry.client;
  const oldJson=res.json.bind(res);
  res.json=function(data){
    saveClient(entry.sid,entry.client).then(()=>oldJson(data)).catch(next);
    return res;
  };
  next();
}));


app.get('/api/profile',wrap(async(_req,res)=>res.json(clean(await res.locals.client.user.getProfile()))));

app.get('/api/friends',wrap(async(_req,res)=>res.json(clean(await res.locals.client.friends.getAllFriends()))));

// Lấy cả feed mới nhất lẫn lịch sử đã được chia sẻ với tài khoản này.

app.get('/api/feed',wrap(async(req,res)=>{

  const cursor=typeof req.query.cursor==='string'?req.query.cursor:'';

  if(cursor.length>2048) return res.status(400).json({error:'Cursor không hợp lệ.'});

  if(typeof res.locals.client.moments.getMoments!=='function') return res.status(501).json({error:'Cập nhật locket.js để dùng getMoments().'});

  const history=await res.locals.client.moments.getMoments({limit:30,pageToken:cursor||null});

  // SDK getMoments() gán user_uid bằng UID người xem. Đọc trường user
  // từ lịch sử Firestore để lấy đúng người đăng (kể cả khi ảnh dùng URL CDN).
  const historyAuthors = new Map();
  try {
    const client = res.locals.client;
    const token = await client.session.getValidToken();
    const structuredQuery = {
      from: [{collectionId:'entries'}],
      orderBy: [
        {field:{fieldPath:'date'},direction:'DESCENDING'},
        {field:{fieldPath:'__name__'},direction:'DESCENDING'}
      ],
      limit:30
    };
    const page = cursor && client.moments.decodeQueryCursor(cursor);
    if (page) structuredQuery.startAt = {
      values:[
        {timestampValue:page.date},
        {referenceValue:page.docName}
      ],
      before:false
    };
    const historyUrl = 'https://firestore.googleapis.com/v1/projects/locket-4252a/databases/locket/documents/history/'
      + encodeURIComponent(client.session.uid) + ':runQuery';
    const rawResponse = await fetch(historyUrl, {
      method:'POST',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({structuredQuery}),
      signal:AbortSignal.timeout(12000)
    });
    if (rawResponse.ok) {
      const rows = await rawResponse.json();
      for (const row of Array.isArray(rows)?rows:[]) {
        const doc = row.document;
        if (!doc || !doc.fields) continue;
        const f = doc.fields;
        const mid = f.canonical_uid?.stringValue || f.moment_uid?.stringValue || doc.name?.split('/').pop();
        const rawUser = f.user?.stringValue || f.user?.referenceValue ||
          f.user_uid?.stringValue || f.sender_uid?.stringValue ||
          f.sender?.stringValue || f.owner_uid?.stringValue ||
          f.user?.mapValue?.fields?.uid?.stringValue || '';
        const owner = String(rawUser).split('/').pop();
        if (mid && owner && /^[A-Za-z0-9_-]{8,128}$/.test(owner)) historyAuthors.set(String(mid),owner);
      }
    } else {
      console.warn('[Locket] Không đọc được tác giả lịch sử:',rawResponse.status);
    }
  } catch(err) {
    console.warn('[Locket] Không thể bổ sung người đăng từ Firestore:',err.message);
  }

  // SDK gán nhầm UID của người xem cho bài lịch sử. Lấy UID chủ media
  // từ đường dẫn Firebase Storage users/<uid>/moments/... khi có đủ bằng chứng.
  const mediaOwner = moment => {
    for (const url of [moment.image_url, moment.thumbnail_url, moment.video_url]) {
      if (typeof url !== 'string' || !url) continue;
      try {
        const parsed = new URL(url);
        if (!parsed.hostname.endsWith('.googleapis.com')) continue;
        const storagePath = decodeURIComponent(parsed.pathname);
        const match = storagePath.match(/\/users\/([A-Za-z0-9_-]{8,128})\/moments\//);
        if (match) return match[1];
      } catch (_) { /* Không dùng URL không hợp lệ. */ }
    }
    return '';
  };
  const older = Array.isArray(history?.moments)
    ? history.moments.map(m => {
        const { user_uid: _viewerUid, ...moment } = m;
        const mid = String(moment.moment_uid || moment.canonical_uid || moment.id || '');
        const owner = historyAuthors.get(mid) || mediaOwner(moment);
        return owner ? { ...moment, user_uid: owner } : moment;
      })
    : [];

  let latest=[];

  if(!cursor){

    try{

      const feed=await res.locals.client.moments.getLatest();

      latest=Array.isArray(feed)?feed:Array.isArray(feed?.moments)?feed.moments:[];

    }catch(err){console.warn('[Locket] Không tải được feed mới nhất:',err.message);}

  }

  const items=new Map();

  for(const m of older){

    const key=m.moment_uid||m.canonical_uid||m.id;

    if(key) items.set(String(key),m);

  }

  for(const m of latest){

    const key=m.moment_uid||m.canonical_uid||m.id;

    if(key) items.set(String(key),{...(items.get(String(key))||{}),...m});

  }

  const dateMs=m=>{

    const v=m.date||m.created_at||m.createdAt||m.timestamp;

    if(typeof v==='number')return v<1e11?v*1000:v;

    if(typeof v==='string'&&/^\d+$/.test(v)){const n=Number(v);return n<1e11?n*1000:n;}

    if(v&&typeof v==='object')return Number(v._seconds||v.seconds||0)*1000;

    return Date.parse(v||'')||0;

  };

  const moments=[...items.values()].sort((a,b)=>dateMs(b)-dateMs(a));

  // Gắn hồ sơ người đăng từ UID xác minh được. Không đoán người đăng khi UID thiếu.
  const authorUid = m => {
    const value = m.user_uid || m.author_uid || m.sender_uid || m.user || m.sender;
    const id = typeof value === 'string' ? value : (value && typeof value === 'object'
      ? (value.uid || value.user_uid || value.id || '') : '');
    const normalized = String(id).split('/').pop();
    return /^[A-Za-z0-9_-]{8,128}$/.test(normalized) ? normalized : '';
  };
  const client = res.locals.client;
  const ids=[...new Set(moments.map(authorUid).filter(Boolean))].slice(0,30);
  const profiles = new Map();
  await Promise.all(ids.map(async id=>{
    try {
      const profile = await client.user.getProfile(id);
      if(profile && typeof profile==='object') profiles.set(id,profile);
    } catch(err) {
      console.warn('[Locket] Không tải được hồ sơ người đăng:',id,err.message);
    }
  }));
  for(const moment of moments){
    const id=authorUid(moment);
    if(!id)continue;
    moment.user_uid=id;
    const profile=profiles.get(id);
    if(profile) moment.author_profile=profile;
  }

  res.json(clean({moments,nextPageToken:history?.nextPageToken||null}));

}));





app.get('/api/moment-views', wrap(async (req, res) => {

  const momentUid = String(req.query.id || '').trim();



  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(momentUid)) {

    return res.status(400).json({

      error: 'Moment UID không hợp lệ.'

    });

  }



  const myUid = res.locals.client.session.uid;



  if (!myUid) {

    return res.status(401).json({

      error: 'Chưa đăng nhập Locket.'

    });

  }



  let owned = false;



  try {

    const myMoments = await res.locals.client.moments.getAllMyMoments({

      limit: 100

    });



    owned = Array.isArray(myMoments) && myMoments.some(m =>

      String(m.moment_uid || m.canonical_uid || m.id || '') === momentUid

    );

  } catch (err) {

    console.warn('getAllMyMoments:', err.message);

  }



  if (!owned) {

    try {

      let cursor = null;



      for (let page = 0; page < 5; page++) {

        const data = await res.locals.client.moments.getMoments({

          filteredByUserId: myUid,

          limit: 100,

          pageToken: cursor

        });



        const posts = Array.isArray(data?.moments)

          ? data.moments

          : [];



        owned = posts.some(m =>

          String(m.moment_uid || m.canonical_uid || m.id || '') === momentUid

        );



        if (owned) break;



        cursor = data?.nextPageToken || null;

        if (!cursor || !posts.length) break;

      }

    } catch (err) {

      console.warn('getMoments:', err.message);

    }

  }



  if (!owned) {

    return res.status(403).json({

      error: 'Không xác minh được video thuộc tài khoản của bạn.'

    });

  }



  const response = await res.locals.client.moments.getViews(momentUid);

  const data = response?.data || response || {};



  const viewers = Array.isArray(data.moment_views)

    ? data.moment_views

    : Array.isArray(data.viewers)

      ? data.viewers

      : [];



  res.json(clean({

    count: data.count ?? data.views_count ?? viewers.length,

    moment_views: viewers,

    reactions: data.reactions || []

  }));
}));

app.get('/api/archive', wrap(async (req, res) => {

  const myUid = res.locals.client.session.uid;

  const results = new Map();

  const warnings = [];



  // Nguồn 1: Bài đã đăng do SDK truy xuất

  try {

    const posted = await res.locals.client.moments.getAllMyMoments({

      limit: 100

    });



    for (const moment of Array.isArray(posted) ? posted : []) {

      const id = moment.moment_uid ||

                 moment.canonical_uid ||

                 moment.id;



      if (id) {

        results.set(String(id), moment);

      }

    }

  } catch (err) {

    warnings.push("getAllMyMoments: " + err.message);

  }



  // Nguồn 2: Lịch sử Firestore, lọc theo tài khoản của bạn

  try {

    let cursor = null;



    for (let page = 0; page < 5; page++) {

      const data = await res.locals.client.moments.getMoments({

        filteredByUserId: myUid,

        limit: 100,

        pageToken: cursor

      });



      const moments = Array.isArray(data?.moments)

        ? data.moments

        : [];



      for (const moment of moments) {

        const id = moment.moment_uid ||

                   moment.canonical_uid ||

                   moment.id;



        if (!id) continue;



        const key = String(id);

        const old = results.get(key) || {};



        results.set(key, {

          ...moment,

          ...old,

          user_uid: myUid

        });

      }



      cursor = data?.nextPageToken || null;



      if (!cursor || !moments.length) break;

    }

  } catch (err) {

    warnings.push("getMoments: " + err.message);

  }



  const moments = [...results.values()].sort((a, b) => {

    const toTime = v => {

      if (!v) return 0;

      if (typeof v === "number") {

        return v < 1e11 ? v * 1000 : v;

      }

      if (/^\d+$/.test(String(v))) {

        const n = Number(v);

        return n < 1e11 ? n * 1000 : n;

      }

      return Date.parse(v) || 0;

    };



    return toTime(b.created_at || b.date) -

           toTime(a.created_at || a.date);

  });



  res.json(clean({

    moments,

    total: moments.length,

    warnings

  }));

}));



app.get('/api/friend-moments',wrap(async(req,res)=>{
  const uid=String(req.query.uid||'').trim();
  const cursor=typeof req.query.cursor==='string'?req.query.cursor:'';
  if(!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || cursor.length>2048)
    return res.status(400).json({error:'UID bạn bè hoặc trang lưu trữ không hợp lệ.'});

  const client=res.locals.client;
  const friends=await client.friends.getAllFriends();
  if(!Array.isArray(friends) || !friends.some(friend=>String(friend.uid||friend.user_uid||friend.id||'')===uid))
    return res.status(403).json({error:'Chỉ xem được khoảnh khắc của bạn bè.'});

  let history;
  try {
    history=await client.moments.getMoments({
      filteredByUserId:uid, limit:50, pageToken:cursor||null
    });
  }catch(err){
    console.warn('[Friend archive] Không lấy được trang lịch sử:',err.message);
    // Không trả các bài lẫn tác giả nếu truy vấn lưu trữ không thành công.
    return res.status(502).json({error:'Chưa truy cập được lưu trữ của người bạn này.'});
  }
  const moments=Array.isArray(history?.moments)?history.moments.map(m=>({
    ...m, user_uid:uid
  })):[];
  // Bài mới nhất có thể chưa xuất hiện trong Firestore history.
  if(!cursor){
    try{
      const recent=await client.moments.getSharedMomentsByUser(uid,50);
      const seen=new Set(moments.map(m=>String(m.moment_uid||m.canonical_uid||m.id||'')));
      for(const m of Array.isArray(recent)?recent:[]){
        const id=String(m.moment_uid||m.canonical_uid||m.id||'');
        if(id&&!seen.has(id)){
          moments.push({...m,user_uid:uid});
          seen.add(id);
        }
      }
    }catch(err){console.warn('[Friend archive] Không lấy được bài mới:',err.message);}
  }
  const toTimestamp=m=>{
    const x=m.created_at||m.date||m.timestamp||0;
    if(typeof x==='object')return Number(x._seconds||x.seconds||0)*1000;
    if(/^\d+$/.test(String(x)))return Number(x)<1e11?Number(x)*1000:Number(x);
    return Date.parse(String(x))||0;
  };
  moments.sort((x,y)=>toTimestamp(y)-toTimestamp(x));
  res.json(clean({
    moments,
    nextPageToken:history?.nextPageToken||null
  }));
}));

app.get('/api/chats',wrap(async(_req,res)=>res.json(clean(await res.locals.client.chat.getConversations()))));


const typingKey=(sender,recipient)=>'locket:typing:'+crypto.createHash('sha256').update(sender+':'+recipient).digest('hex');
// Typing indicators from this web client only, not native Locket.
app.post('/api/chat-typing',wrap(async(req,res)=>{
  const receiver=String(req.body?.uid||'');
  if(!/^[\w-]{1,128}$/.test(receiver))return res.status(400).json({error:'UID không hợp lệ.'});
  const sender=String(res.locals.client.session.uid||'');
  if(!sender)return res.status(401).json({error:'Chưa đăng nhập.'});
  const all=await res.locals.client.friends.getAllFriends();
  if(!Array.isArray(all)||!all.some(f=>String(f.uid||f.id||'')===receiver))return res.status(403).json({error:'Không phải bạn bè.'});
  const key=typingKey(sender,receiver);
  if(req.body?.typing===true)await redis('SET',key,'1','EX',7);
  else await redis('DEL',key);
  res.json({ok:true});
}));
app.get('/api/chat-typing',wrap(async(req,res)=>{
  const other=String(req.query.uid||'');
  if(!/^[\w-]{1,128}$/.test(other))return res.status(400).json({error:'UID không hợp lệ.'});
  const sender=String(res.locals.client.session.uid||'');
  if(!sender)return res.status(401).json({error:'Chưa đăng nhập.'});
  const all=await res.locals.client.friends.getAllFriends();
  if(!Array.isArray(all)||!all.some(f=>String(f.uid||f.id||'')===other))return res.status(403).json({error:'Không phải bạn bè.'});
  const typing=await redis('GET',typingKey(other,sender));
  res.json({typing:typing==='1'});
}));

app.get('/api/messages',wrap(async(req,res)=>{
  const other=String(req.query.uid||'').trim();
  if(!/^[\w-]{1,128}$/.test(other))return res.status(400).json({error:'UID không hợp lệ.'});
  const client=res.locals.client;
  const messages=await client.chat.getMessages({otherUserId:other});
  // SDK không đọc moment_uid trong Firestore chat, nên bổ sung trường đó.
  const conversations=await client.chat.getConversations();
  const conversation=conversations.find(c=>String(c.peer_uid||'')===other);
  if(conversation && Array.isArray(messages)){
    try{
      const token=await client.session.getValidToken();
      const url='https://firestore.googleapis.com/v1/projects/locket-4252a/databases/(default)/documents/conversations/'+encodeURIComponent(conversation.conversation_id)+'/messages?pageSize=100';
      const response=await fetch(url,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(12000)});
      if(response.ok){
        const payload=await response.json();
        const extra=new Map();
        for(const doc of payload.documents||[]){
          const f=doc.fields||{};
          const id=doc.name.split('/').pop();
          const moment=String(f.moment_uid?.stringValue||f.moment?.stringValue||f.moment_id?.stringValue||'');
          if(moment)extra.set(id,moment);
        }
        const momentIds=[...new Set(extra.values())].slice(0,100);
        let maps=new Map();
        if(momentIds.length){
          const values=await redis('MGET',...momentIds.map(id=>'locket:chat:photo:'+id));
          if(Array.isArray(values)){
            momentIds.forEach((id,i)=>{if(values[i]){try{maps.set(id,JSON.parse(values[i]));}catch{}}});
          }
        }
        for(const msg of messages){
          const mid=extra.get(String(msg.message_id||''));
          if(!mid)continue;
          msg.moment_uid=mid;
          const image=maps.get(mid);
          if(image&&image.sender===other||image&&image.recipient===other&&image.sender===client.session.uid){
            msg.image_url=image.url;
            msg.image_caption=image.caption||'';
          }
        }
      }
    }catch(err){console.warn('[Chat photo] Không tải được metadata ảnh:',err.message);}
  }
  res.json(clean(messages));
}));

// AI camera filter: authenticated, per-account quota, no automatic posting.
app.post('/api/chat/photo',upload.single('photo'),wrap(async(req,res)=>{
  const other=String(req.body.uid||'').trim();
  const file=req.file;
  if(!/^[\w-]{1,128}$/.test(other))return res.status(400).json({error:'Người nhận không hợp lệ.'});
  if(!file||!mediaTypes.image.has(file.mimetype)||file.size>12*1024*1024)
    return res.status(400).json({error:'Chỉ hỗ trợ ảnh JPG, PNG hoặc WebP tối đa 12 MB.'});
  const client=res.locals.client;
  const friends=await client.friends.getAllFriends();
  if(!Array.isArray(friends)||!friends.some(f=>String(f.uid||f.id||'')===other))
    return res.status(403).json({error:'Người nhận không thuộc danh sách bạn bè.'});
  const caption=String(req.body.caption||'').slice(0,250);
  // Upload đúng một lần để giữ URL ảnh cho cả hai bản web.
  // SDK nhận URL Firebase Storage trong post() và sẽ không tải lại tệp.
  const photoUrl=await client.moments.uploadImage(file.buffer);
  if(!String(photoUrl).startsWith('https://'))
    return res.status(502).json({error:'Locket không trả đường dẫn ảnh hợp lệ.'});
  const moment=await client.moments.post({image:photoUrl,caption,isPrivate:false,recipients:[other]});
  const id=String(moment?.canonical_uid||moment?.moment_uid||moment?.id||'');
  if(!/^[\w-]{1,128}$/.test(id))
    return res.status(502).json({error:'Ảnh đã đăng nhưng Locket không trả ID để gửi vào chat.'});
  try{
    await client.chat.sendMoment(other,id,caption||'Đã gửi ảnh');
  }catch(err){
    return res.status(502).json({error:'Ảnh đã đăng lên Locket nhưng không gửi được vào hội thoại: '+err.message});
  }
  if(photoUrl.startsWith('https://')){
    await redis('SET','locket:chat:photo:'+id,JSON.stringify({url:photoUrl,sender:client.session.uid,recipient:other,caption}),'EX',2592000)
      .catch(err=>console.warn('[Chat photo] Không lưu được preview:',err.message));
  }
  res.json({ok:true,moment_uid:id,image_url:photoUrl||null});
}));

app.post('/api/message/recall', wrap(async (req, res) => {
  const conversationUid = String(
    req.body?.conversationUid || ''
  ).trim();

  const messageUid = String(
    req.body?.messageUid || ''
  ).trim();

  if (
    !/^[\w-]{1,128}$/.test(conversationUid) ||
    !/^[\w-]{1,128}$/.test(messageUid)
  ) {
    return res.status(400).json({
      error: 'Thông tin tin nhắn không hợp lệ.'
    });
  }

  const conversations = await res.locals.client.chat.getConversations();

  const conversation = conversations.find(
    c => String(c.conversation_id) === conversationUid
  );

  if (!conversation) {
    return res.status(403).json({
      error: 'Bạn không thuộc cuộc trò chuyện này.'
    });
  }

  const messages = await res.locals.client.chat.fetchMessagesFromServer({
    conversationId: conversationUid
  });

  const target = messages.find(
    m => String(m.message_id) === messageUid
  );

  if (!target) {
    return res.status(404).json({
      error: 'Không tìm thấy tin nhắn trên máy chủ.'
    });
  }

  if (String(target.sender_uid) !== String(res.locals.client.session.uid)) {
    return res.status(403).json({
      error: 'Bạn chỉ được thu hồi tin nhắn của mình.'
    });
  }

  const result = await res.locals.client.chat.deleteMessage(
    conversationUid,
    messageUid,
    true
  );

  if (result?.status && result.status !== 200) {
    return res.status(502).json({
      error: 'Locket không xác nhận thu hồi thành công.'
    });
  }

  res.json({
    ok: true,
    message: 'Đã gửi yêu cầu thu hồi tới Locket.'
  });
}));

app.post('/api/message',wrap(async(req,res)=>{

  const {uid,message}=req.body||{};

  if(typeof uid!=='string'||typeof message!=='string'||!/^[\w-]{1,128}$/.test(uid.trim())||!message.trim()||message.length>4000) return res.status(400).json({error:'Người nhận hoặc tin nhắn không hợp lệ.'});

  const response=await res.locals.client.chat.sendMessage({receiverUid:uid.trim(),text:message.trim()});

  res.json({ok:true,data:clean(response)});

}));

app.post('/api/post',upload.single('media'),wrap(async(req,res)=>{

  const file=req.file;

  if(!file) return res.status(400).json({error:'Hãy chọn ảnh hoặc video.'});

  const kind=file.mimetype.startsWith('image/')?'image':'video';

  if(!mediaTypes[kind].has(file.mimetype)) return res.status(400).json({error:'Định dạng không được hỗ trợ.'});

  if(kind==='image'&&file.size>12*1024*1024) return res.status(400).json({error:'Ảnh tối đa 12 MB.'});

  if(kind==='video'&&file.size>60*1024*1024) return res.status(400).json({error:'Video tối đa 60 MB trước nén.'});

  const caption=typeof req.body.caption==='string'?req.body.caption.slice(0,250):'';
  const textColor=String(req.body.textColor||'#FFFFFF').trim();
  if(!/^#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?$/.test(textColor))
    return res.status(400).json({error:'Màu chữ không hợp lệ.'});
  let captionColors;
  try { captionColors=JSON.parse(req.body.captionColors||'[]'); }
  catch { return res.status(400).json({error:'Màu nền caption không hợp lệ.'}); }
  if(!Array.isArray(captionColors)||captionColors.length>2||
     captionColors.some(color=>typeof color!=='string'||!/^#[0-9a-fA-F]{6}$/.test(color)))
    return res.status(400).json({error:'Màu nền caption không hợp lệ.'});

  const visibility=String(req.body.visibility||'all');

  if(!['all','private','selected'].includes(visibility)) return res.status(400).json({error:'Chế độ gửi không hợp lệ.'});

  let recipients=null;

  if(visibility==='selected') {

    try { recipients=JSON.parse(req.body.recipients); }

    catch { return res.status(400).json({error:'Danh sách người nhận không hợp lệ.'}); }

    if(!Array.isArray(recipients)||recipients.length<1||recipients.length>200||recipients.some(x=>typeof x!=='string'||!/^[\w-]{1,128}$/.test(x)))

      return res.status(400).json({error:'Cần chọn ít nhất một bạn bè hợp lệ.'});

    recipients=[...new Set(recipients)];

    const friendData=await res.locals.client.friends.getAllFriends();

    const friendList=Array.isArray(friendData)?friendData:friendData?.friends||friendData?.users||friendData?.data||[];

    const friendIds=new Set(friendList.map(f=>String(f.uid||f.user_id||f.userId||f.id||f.user?.uid||'')));

    if(!recipients.every(id=>friendIds.has(id))) return res.status(400).json({error:'Người nhận không thuộc danh sách bạn bè đã xác minh.'});

  }

  const params={caption,textColor,colors:captionColors,isPrivate:visibility==='private',recipients};

  params[kind]=file.buffer;

  const response=await res.locals.client.moments.post(params);

  res.json({ok:true,data:clean(response)});

}));

app.use('/api',(_req,res)=>res.status(404).json({error:'API không tồn tại.'}));

app.use((err,_req,res,_next)=>{

  console.error('[Locket Web]',err);

  res.status(err.status||500).json({error:err.message||'Có lỗi xảy ra.'});

});


if (require.main === module) {
  app.listen(port, '0.0.0.0', () => {
    console.log(`Locket Web: http://localhost:${port}`);
  });
}

module.exports = app;

