/**
 * HugNa — Code.gs (backend ตัวจริง)
 * --------------------------------------------------------------
 * ไฟล์นี้ "ไม่ต้อง" วางใน Apps Script — Loader.gs ดึงจาก GitHub มารันเอง
 * แก้ไฟล์นี้แล้ว push ขึ้น main ก็มีผลภายในไม่กี่นาที (หรือเรียก ?refresh=1)
 *
 * ถ้าเพิ่มบริการ Google ตัวใหม่ (เช่น GmailApp) ต้องเพิ่มใน authorize()
 * ของ Loader.gs แล้ววาง Loader ใหม่ + Deploy ใหม่ ไม่งั้นจะไม่มีสิทธิ์
 * --------------------------------------------------------------
 */
var HUGNA_BACKEND = true;
var VERSION = '1.12.0';

var SESSION_DAYS = 30;
var HASH_ROUNDS = 300;

var SCHEMA = {
  Users:     ['id', 'username', 'name', 'role', 'passHash', 'salt', 'active', 'createdAt', 'lastLogin', 'favs'],
  Sessions:  ['token', 'userId', 'expires', 'createdAt'],
  Companies: ['id', 'name', 'taxId', 'branch', 'address', 'signer', 'signerTitle', 'sigFileId', 'stampFileId', 'active', 'createdAt', 'updatedAt', 'phone', 'bankName', 'bankAccount', 'bankAccountName', 'type'],
  Certs:     ['id', 'companyId', 'payeeId', 'book', 'no', 'issueDate', 'form', 'seq', 'payeeType', 'payeeName', 'payeeTaxId', 'payeeBranch',
              'payeeAddress', 'payer', 'payerOther', 'items', 'funds', 'totalAmount', 'totalTax', 'useSig', 'useStamp', 'coSnap',
              'status', 'createdBy', 'createdByName', 'createdAt', 'updatedAt', 'memo'],
  Payees:    ['id', 'type', 'name', 'taxId', 'branch', 'address', 'tags', 'defItem', 'form', 'active', 'createdBy', 'createdAt', 'updatedAt', 'lastUsed'],
  Tags:      ['id', 'name', 'color', 'createdAt'],
  Docs:      ['id', 'type', 'subtype', 'companyId', 'no', 'docDate', 'status', 'title', 'total', 'data', 'createdBy', 'createdByName', 'createdAt', 'updatedAt', 'deleted'],
  Files:     ['id', 'ownerType', 'ownerId', 'kind', 'name', 'mime', 'size', 'createdBy', 'createdByName', 'createdAt', 'active'],
  Settings:  ['key', 'value'],
  Log:       ['time', 'userId', 'username', 'action', 'detail']
};
var JSON_FIELDS = { items: 1, funds: 1, coSnap: 1, tags: 1, defItem: 1, favs: 1, data: 1 };
var JSON_ARRAYS = { items: 1, tags: 1, favs: 1 };
var TAG_COLORS = ['#2b8a3e', '#e67700', '#c4161c', '#d9480f', '#0b7285', '#1c64d1', '#6741d9', '#a61e4d', '#495057'];

/* ================= entry points ================= */
function doGet(e) { return respond_((e && e.parameter) || {}); }
function doPost(e) {
  var req = {};
  try { req = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (x) { req = {}; }
  return respond_(req);
}
function respond_(req) {
  var out;
  try {
    out = { ok: true, data: dispatch_(req || {}) };
  } catch (err) {
    out = { ok: false, error: String(err && err.message ? err.message : err), code: (err && err.code) || 'error' };
  }
  out.version = VERSION;
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

var PUBLIC = { ping: 1, status: 1, setup: 1, login: 1 };
var ADMIN = { setDocStatus: 1, saveCompany: 1, deleteCompany: 1, users: 1, saveUser: 1, log: 1, setCodeRef: 1, system: 1, deleteTag: 1 };

function dispatch_(req) {
  var action = String(req.action || 'ping');
  var fn = API[action];
  if (!fn) throw err_('ไม่รู้จักคำสั่ง: ' + action, 'bad_action');
  var user = null;
  if (!PUBLIC[action]) {
    user = auth_(req.token);
    if (ADMIN[action] && user.role !== 'admin') throw err_('ต้องเป็นผู้ดูแลระบบ (admin)', 'forbidden');
  }
  return fn(req, user);
}

/* ================= API ================= */
var API = {
  ping: function () {
    return { version: VERSION, time: new Date().toISOString(), loader: typeof LOADER !== 'undefined' ? LOADER.info() : null };
  },

  status: function () {
    return { version: VERSION, needsSetup: rows_('Users').length === 0 };
  },

  /** สร้างแอดมินคนแรก (ใช้ได้เฉพาะตอนยังไม่มีผู้ใช้) */
  setup: function (req) {
    return withLock_(function () {
      if (rows_('Users').length) throw err_('ตั้งค่าไปแล้ว', 'forbidden');
      var u = makeUser_(req.username, req.name, 'admin', req.password);
      append_('Users', u);
      log_(u, 'setup', 'สร้างแอดมินคนแรก');
      return withData_(session_(u), req);
    });
  },

  login: function (req) {
    var uname = normUser_(req.username);
    var cache = CacheService.getScriptCache();
    var failKey = 'fail_' + uname;
    var fails = parseInt(cache.get(failKey) || '0', 10);
    if (fails >= 8) throw err_('ล็อกอินผิดหลายครั้ง กรุณารอ 10 นาที', 'locked');
    var u = rows_('Users').filter(function (r) { return r.username === uname; })[0];
    if (!u || String(u.active) === 'false' || hash_(String(req.password || ''), u.salt) !== u.passHash) {
      cache.put(failKey, String(fails + 1), 600);
      throw err_('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง', 'bad_login');
    }
    cache.remove(failKey);
    update_('Users', 'id', u.id, { lastLogin: now_() });
    return withData_(session_(u), req);
  },

  logout: function (req, user) {
    var s = rows_('Sessions').filter(function (r) { return r.token === req.token; })[0];
    if (s) deleteRow_('Sessions', s._row);
    CacheService.getScriptCache().remove('sess_' + req.token);
    return true;
  },

  me: function (req, user) { return user; },

  /** ข้อมูลตั้งต้นทั้งหมดที่หน้าแอปต้องใช้ */
  bootstrap: function (req, user) {
    var companies = rows_('Companies').filter(function (c) { return String(c.active) !== 'false'; }).map(cleanCompany_);
    var certs = rows_('Certs').filter(function (c) { return c.status !== 'deleted'; }).map(cleanCert_);
    var payees = rows_('Payees').filter(function (p) { return String(p.active) !== 'false'; }).map(cleanPayee_);
    var tags = rows_('Tags').map(function (t) { return { id: t.id, name: t.name, color: t.color }; });
    var me = rows_('Users').filter(function (u) { return u.id === user.id; })[0];
    var u = me ? cleanUser_(me) : user;
    var files = rows_('Files').filter(function (f) { return String(f.active) !== 'false'; }).map(cleanFile_);
    var docs = rows_('Docs').filter(function (d) { return String(d.deleted) !== 'true' && canSeeDoc_(d, user); }).map(cleanDoc_);
    var hidden = hiddenDocIds_(user);
    files = files.filter(function (f) { return !(f.ownerType === 'doc' && hidden[f.ownerId]); });
    return { user: u, companies: companies, certs: certs, payees: payees, tags: tags, files: files, docs: docs, version: VERSION };
  },

  /** รูปลายเซ็น/ตรายาง (ส่งเป็น data URL) */
  image: function (req) {
    var id = String(req.fileId || '');
    var ok = rows_('Companies').some(function (c) { return c.sigFileId === id || c.stampFileId === id; });
    if (!ok) throw err_('ไม่พบไฟล์', 'not_found');
    var blob = DriveApp.getFileById(id).getBlob();
    return { fileId: id, dataUrl: 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes()) };
  },

  saveCert: function (req, user) {
    var c = req.cert || {};
    if (!c.companyId) throw err_('ยังไม่ได้เลือกบริษัท');
    if (!String(c.payeeName || '').trim()) throw err_('ใส่ชื่อผู้ถูกหักภาษี');
    var items = (c.items || []).filter(function (it) { return num_(it.amount) > 0; });
    if (!items.length) throw err_('ใส่จำนวนเงินอย่างน้อย 1 รายการ');
    return withLock_(function () {
      var company = rows_('Companies').filter(function (x) { return x.id === c.companyId; })[0];
      if (!company) throw err_('ไม่พบบริษัท');
      var existing = c.id ? rows_('Certs').filter(function (x) { return x.id === c.id; })[0] : null;
      if (existing && user.role !== 'admin' && existing.createdBy !== user.id) throw err_('แก้ได้เฉพาะใบที่คุณออกเอง', 'forbidden');
      var book = String(c.book || (new Date().getFullYear() + 543));
      var no = String(c.no || '').trim();
      var all = rows_('Certs');
      if (!no) no = nextNo_(all, c.companyId, book);
      var dup = all.filter(function (x) { return x.companyId === c.companyId && String(x.book) === book && String(x.no) === no && x.id !== c.id && x.status !== 'deleted'; })[0];
      if (dup) throw err_('เลขที่ ' + book + '/' + no + ' ถูกใช้แล้ว', 'duplicate');
      var totalAmount = 0, totalTax = 0;
      items.forEach(function (it) {
        var a = round2_(num_(it.amount)), t = round2_(a * num_(it.rate) / 100);
        totalAmount += a; totalTax += t;
      });
      var payeeId = upsertPayee_(c, user);
      var rec = {
        id: existing ? existing.id : Utilities.getUuid(),
        companyId: c.companyId, payeeId: payeeId, book: book, no: no, issueDate: str_(c.issueDate, 10), form: num_(c.form), seq: str_(c.seq, 20),
        payeeType: c.payeeType === 'p' ? 'p' : 'j', payeeName: str_(c.payeeName, 200), payeeTaxId: digits_(c.payeeTaxId),
        payeeBranch: str_(c.payeeBranch, 60), payeeAddress: str_(c.payeeAddress, 400), payer: num_(c.payer),
        payerOther: str_(c.payerOther, 100), items: items, funds: c.funds || {},
        totalAmount: round2_(totalAmount), totalTax: round2_(totalTax),
        useSig: c.useSig !== false, useStamp: c.useStamp !== false, memo: str_(c.memo, 300),
        coSnap: existing && existing.coSnap ? existing.coSnap : snapCompany_(company),
        status: 'active',
        createdBy: existing ? existing.createdBy : user.id,
        createdByName: existing ? existing.createdByName : user.name,
        createdAt: existing ? existing.createdAt : now_(),
        updatedAt: now_()
      };
      if (existing) update_('Certs', 'id', rec.id, rec); else append_('Certs', rec);
      log_(user, existing ? 'editCert' : 'newCert', book + '/' + no + ' ' + rec.payeeName);
      return cleanCert_(rec);
    });
  },

  deleteCert: function (req, user) {
    return withLock_(function () {
      var c = rows_('Certs').filter(function (x) { return x.id === req.id; })[0];
      if (!c) throw err_('ไม่พบเอกสาร');
      if (user.role !== 'admin' && c.createdBy !== user.id) throw err_('ลบได้เฉพาะใบที่คุณออกเอง', 'forbidden');
      update_('Certs', 'id', c.id, { status: 'deleted', updatedAt: now_() });
      log_(user, 'deleteCert', c.book + '/' + c.no + ' ' + c.payeeName);
      return true;
    });
  },

  saveCompany: function (req, user) {
    var c = req.company || {};
    if (!String(c.name || '').trim()) throw err_('ใส่ชื่อบริษัท');
    return withLock_(function () {
      var existing = c.id ? rows_('Companies').filter(function (x) { return x.id === c.id; })[0] : null;
      var rec = {
        id: existing ? existing.id : Utilities.getUuid(),
        type: c.type === 'p' ? 'p' : 'j',  // p = บุคคลธรรมดา (ไม่มีสาขา)
        name: str_(c.name, 200), taxId: digits_(c.taxId), branch: c.type === 'p' ? '' : str_(c.branch, 60), address: str_(c.address, 400),
        signer: str_(c.signer, 120), signerTitle: str_(c.signerTitle, 120),
        phone: str_(c.phone, 60), bankName: str_(c.bankName, 80), bankAccount: str_(c.bankAccount, 40), bankAccountName: str_(c.bankAccountName, 160),
        sigFileId: existing ? existing.sigFileId : '', stampFileId: existing ? existing.stampFileId : '',
        active: true, createdAt: existing ? existing.createdAt : now_(), updatedAt: now_()
      };
      // sig / stamp: undefined = ไม่เปลี่ยน, null/'' = ลบ, 'data:image/...' = รูปใหม่
      ['sig', 'stamp'].forEach(function (k) {
        var field = k + 'FileId', val = c[k];
        if (val === undefined) return;
        if (rec[field]) { try { DriveApp.getFileById(rec[field]).setTrashed(true); } catch (x) {} }
        rec[field] = val ? saveImage_(val, rec.name + '-' + k) : '';
      });
      if (existing) update_('Companies', 'id', rec.id, rec); else append_('Companies', rec);
      log_(user, existing ? 'editCompany' : 'newCompany', rec.name);
      return cleanCompany_(rec);
    });
  },

  deleteCompany: function (req, user) {
    return withLock_(function () {
      var c = rows_('Companies').filter(function (x) { return x.id === req.id; })[0];
      if (!c) throw err_('ไม่พบบริษัท');
      update_('Companies', 'id', c.id, { active: false, updatedAt: now_() });
      log_(user, 'deleteCompany', c.name);
      return true;
    });
  },

  /**
   * อ่านข้อความจากรูป (OCR) ด้วย Google Drive — แม่นสำหรับภาษาไทย
   * ต้องเปิด "Drive API" ใน Apps Script (บริการ +) ครั้งเดียว — ถ้ายังไม่เปิด หน้าเว็บจะอ่านในเครื่องแทน
   */
  ocr: function (req, user) {
    var m = /^data:(image\/(png|jpeg|webp));base64,(.+)$/.exec(String(req.image || ''));
    if (!m) throw err_('รูปไม่ถูกต้อง');
    var bytes = Utilities.base64Decode(m[3]);
    if (bytes.length > 5000000) throw err_('รูปใหญ่เกินไป');
    var token = ScriptApp.getOAuthToken();
    var auth = { Authorization: 'Bearer ' + token };
    var boundary = 'hugna' + Date.now();
    var meta = JSON.stringify({ name: 'hugna-ocr-' + Date.now(), mimeType: 'application/vnd.google-apps.document', parents: [folder_().getId()] });
    var head = Utilities.newBlob('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + meta +
      '\r\n--' + boundary + '\r\nContent-Type: ' + m[1] + '\r\n\r\n').getBytes();
    var tail = Utilities.newBlob('\r\n--' + boundary + '--').getBytes();
    var res = UrlFetchApp.fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&ocrLanguage=th&fields=id', {
      method: 'post', contentType: 'multipart/related; boundary=' + boundary, payload: head.concat(bytes, tail),
      headers: auth, muteHttpExceptions: true
    });
    if (res.getResponseCode() !== 200) {
      var body = res.getContentText();
      var off = /has not been used|is disabled|accessNotConfigured|SERVICE_DISABLED/i.test(body);
      throw err_(off ? 'ยังไม่ได้เปิด Drive API ใน Apps Script' : 'Google OCR ผิดพลาด (' + res.getResponseCode() + ')', 'ocr_unavailable');
    }
    var id = JSON.parse(res.getContentText()).id, text = '';
    try {
      var ex = UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id + '/export?mimeType=text/plain', { headers: auth, muteHttpExceptions: true });
      text = ex.getContentText('UTF-8');
    } finally {
      UrlFetchApp.fetch('https://www.googleapis.com/drive/v3/files/' + id, { method: 'delete', headers: auth, muteHttpExceptions: true });
    }
    log_(user, 'ocr', text.length + ' ตัวอักษร');
    return { text: text.replace(/^\uFEFF/, ''), engine: 'google' };
  },

  /* ---------- เอกสารอื่น: ใบเบิกเงิน / ใบวางบิล-แจ้งหนี้-ใบเสร็จ-เสนอราคา / หนังสือมอบอำนาจ ---------- */
  saveDoc: function (req, user) {
    var d = req.doc || {};
    var type = DOC_TYPES[d.type] ? d.type : '';
    if (!type) throw err_('ไม่รู้จักประเภทเอกสาร');
    var subtype = type === 'bill' ? (BILL_SUB[d.subtype] ? d.subtype : 'iv') : '';
    var data = d.data && typeof d.data === 'object' ? d.data : {};
    if (JSON.stringify(data).length > 40000) throw err_('ข้อมูลเอกสารยาวเกินไป');
    if (!d.companyId || !rows_('Companies').some(function (c) { return c.id === d.companyId; })) throw err_('ยังไม่ได้เลือกบริษัท');
    var total = 0;
    if (type === 'expense') {
      (data.items || []).forEach(function (it) { total += num_(it.amount); });
      if (!(total > 0)) throw err_('ใส่รายการเบิกอย่างน้อย 1 รายการ');
    } else if (type === 'bill') {
      var sub = 0; (data.items || []).forEach(function (it) { sub += round2_(num_(it.qty || 1) * num_(it.price)); });
      if (!(sub > 0)) throw err_('ใส่รายการอย่างน้อย 1 รายการ');
      total = sub + (data.vat ? round2_(sub * 0.07) : 0);
      if (!data.issuerSnap || !String(data.issuerSnap.name || '').trim()) throw err_('เลือกผู้ออกเอกสาร');
    } else if (type === 'poa') {
      if (!data.grantorSnap || !String(data.grantorSnap.name || '').trim()) throw err_('เลือกผู้มอบอำนาจ');
      if (!data.grantee || !String(data.grantee.name || '').trim()) throw err_('ใส่ชื่อผู้รับมอบอำนาจ');
      if (!String(data.matter || '').trim()) throw err_('ใส่เรื่องที่มอบอำนาจ');
    }
    return withLock_(function () {
      var all = rows_('Docs');
      var existing = d.id ? all.filter(function (x) { return x.id === d.id && String(x.deleted) !== 'true'; })[0] : null;
      if (existing && user.role !== 'admin' && existing.createdBy !== user.id) throw err_('แก้ได้เฉพาะเอกสารที่คุณออกเอง', 'forbidden');
      if (existing && existing.type === 'expense' && user.role !== 'admin' && existing.status !== 'pending' && existing.status !== 'rejected')
        throw err_('ใบเบิกนี้อนุมัติแล้ว แก้ไขไม่ได้', 'forbidden');
      var date = str_(d.docDate, 10) || now_().slice(0, 10);
      var prefix = docPrefix_(type, subtype);
      var no = str_(d.no, 30);
      if (!no) no = nextDocNo_(all, prefix, d.companyId, date);
      if (all.some(function (x) { return x.no === no && x.companyId === d.companyId && x.id !== (existing && existing.id) && String(x.deleted) !== 'true'; }))
        throw err_('เลขที่ ' + no + ' ถูกใช้แล้ว', 'duplicate');
      if (type === 'expense') {
        data.requesterId = existing ? (existing.data || {}).requesterId || existing.createdBy : user.id;
        data.requester = str_(data.requester || (existing ? (existing.data || {}).requester : user.name), 120);
        if (existing) { ['approvedBy', 'approvedAt', 'paidAt', 'paidBy', 'rejectNote'].forEach(function (k) { data[k] = (existing.data || {})[k]; }); }
      }
      var rec = {
        id: existing ? existing.id : Utilities.getUuid(), type: type, subtype: subtype, companyId: d.companyId, no: no, docDate: date,
        status: existing ? (existing.type === 'expense' && existing.status === 'rejected' ? 'pending' : existing.status) : (type === 'expense' ? 'pending' : 'active'),
        title: str_(docTitle_(type, data), 200), total: round2_(total), data: data,
        createdBy: existing ? existing.createdBy : user.id, createdByName: existing ? existing.createdByName : user.name,
        createdAt: existing ? existing.createdAt : now_(), updatedAt: now_(), deleted: false
      };
      if (existing) update_('Docs', 'id', rec.id, rec); else append_('Docs', rec);
      log_(user, existing ? 'editDoc' : 'newDoc', DOC_TYPES[type] + ' ' + no + ' ' + rec.title);
      return cleanDoc_(rec);
    });
  },

  deleteDoc: function (req, user) {
    return withLock_(function () {
      var d = rows_('Docs').filter(function (x) { return x.id === req.id && String(x.deleted) !== 'true'; })[0];
      if (!d) throw err_('ไม่พบเอกสาร');
      if (user.role !== 'admin' && (d.createdBy !== user.id || (d.type === 'expense' && d.status !== 'pending' && d.status !== 'rejected')))
        throw err_('ลบไม่ได้ (ลบได้เฉพาะเอกสารของคุณที่ยังไม่อนุมัติ)', 'forbidden');
      update_('Docs', 'id', d.id, { deleted: true, updatedAt: now_() });
      log_(user, 'deleteDoc', d.no + ' ' + d.title);
      return true;
    });
  },

  /** ใบเบิกเงิน: admin อนุมัติ / ไม่อนุมัติ / จ่ายแล้ว / กลับเป็นรออนุมัติ */
  setDocStatus: function (req, user) {
    var st = String(req.status || '');
    if (['pending', 'approved', 'rejected', 'paid'].indexOf(st) < 0) throw err_('สถานะไม่ถูกต้อง');
    return withLock_(function () {
      var d = rows_('Docs').filter(function (x) { return x.id === req.id && String(x.deleted) !== 'true'; })[0];
      if (!d || d.type !== 'expense') throw err_('ไม่พบใบเบิก');
      var data = d.data || {};
      if (st === 'approved') { data.approvedBy = user.name; data.approvedAt = now_(); data.rejectNote = ''; }
      if (st === 'paid') { if (!data.approvedBy) { data.approvedBy = user.name; data.approvedAt = now_(); } data.paidBy = user.name; data.paidAt = now_(); }
      if (st === 'rejected') { data.rejectNote = str_(req.note, 300); data.approvedBy = ''; data.approvedAt = ''; data.paidAt = ''; }
      if (st === 'pending') { data.approvedBy = ''; data.approvedAt = ''; data.paidAt = ''; data.paidBy = ''; }
      update_('Docs', 'id', d.id, { status: st, data: data, updatedAt: now_() });
      log_(user, 'docStatus', d.no + ' → ' + st);
      d.status = st; d.data = data; d.updatedAt = now_();
      return cleanDoc_(d);
    });
  },

  /* ---------- ไฟล์แนบ: รูปบัตรประชาชน (รายชื่อ) / invoice (ใบ) ---------- */
  uploadFile: function (req, user) {
    var ownerType = { payee: 'payee', cert: 'cert', doc: 'doc' }[req.ownerType] || '';
    if (!ownerType) throw err_('ไม่ระบุว่าแนบกับอะไร');
    var kind = FILE_KINDS[req.kind] ? req.kind : 'other';
    var m = /^data:([\w.+\-]+\/[\w.+\-]+);base64,(.+)$/.exec(String(req.dataUrl || ''));
    if (!m || !FILE_MIMES[m[1]]) throw err_('รองรับเฉพาะรูป (JPG/PNG/WEBP) หรือ PDF');
    var bytes = Utilities.base64Decode(m[2]);
    if (bytes.length > 8000000) throw err_('ไฟล์ใหญ่เกิน 8 MB');
    var owner = ownerType === 'cert'
      ? rows_('Certs').filter(function (x) { return x.id === req.ownerId && x.status !== 'deleted'; })[0]
      : ownerType === 'doc'
      ? rows_('Docs').filter(function (x) { return x.id === req.ownerId && String(x.deleted) !== 'true'; })[0]
      : rows_('Payees').filter(function (x) { return x.id === req.ownerId && String(x.active) !== 'false'; })[0];
    if (!owner) throw err_('ไม่พบเอกสาร/รายชื่อที่จะแนบ');
    if (ownerType !== 'payee' && user.role !== 'admin' && owner.createdBy !== user.id) throw err_('แนบไฟล์ได้เฉพาะเอกสารที่คุณออกเอง', 'forbidden');
    var label = ownerType === 'cert' ? owner.book + '-' + owner.no + ' ' + owner.payeeName : ownerType === 'doc' ? owner.no + ' ' + owner.title : owner.name;
    var fname = Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyyMMdd-HHmm') + ' ' + FILE_KINDS[kind] + ' ' +
      String(label).replace(/[\\\/:*?"<>|]/g, ' ').slice(0, 80) + '.' + FILE_MIMES[m[1]];
    var file = subfolder_(FILE_KINDS[kind]).createFile(Utilities.newBlob(bytes, m[1], fname));
    var rec = { id: file.getId(), ownerType: ownerType, ownerId: owner.id, kind: kind, name: str_(req.name || fname, 120), mime: m[1],
                size: bytes.length, createdBy: user.id, createdByName: user.name, createdAt: now_(), active: true };
    append_('Files', rec);
    log_(user, 'uploadFile', FILE_KINDS[kind] + ' → ' + label);
    return cleanFile_(rec);
  },

  file: function (req, user) {
    var f = rows_('Files').filter(function (x) { return x.id === req.fileId && String(x.active) !== 'false'; })[0];
    if (!f) throw err_('ไม่พบไฟล์', 'not_found');
    if (f.ownerType === 'doc' && hiddenDocIds_(user)[f.ownerId]) throw err_('ไม่พบไฟล์', 'not_found');
    var blob = DriveApp.getFileById(f.id).getBlob();
    return { fileId: f.id, mime: f.mime, dataUrl: 'data:' + f.mime + ';base64,' + Utilities.base64Encode(blob.getBytes()) };
  },

  deleteFile: function (req, user) {
    return withLock_(function () {
      var f = rows_('Files').filter(function (x) { return x.id === req.fileId && String(x.active) !== 'false'; })[0];
      if (!f) throw err_('ไม่พบไฟล์');
      if (user.role !== 'admin' && f.createdBy !== user.id) throw err_('ลบได้เฉพาะไฟล์ที่คุณแนบเอง', 'forbidden');
      update_('Files', 'id', f.id, { active: false });
      try { DriveApp.getFileById(f.id).setTrashed(true); } catch (x) {}
      log_(user, 'deleteFile', f.name);
      return true;
    });
  },

  /* ---------- รายชื่อผู้ถูกหักภาษี ---------- */
  savePayee: function (req, user) {
    var p = req.payee || {};
    if (!String(p.name || '').trim()) throw err_('ใส่ชื่อผู้ถูกหักภาษี');
    return withLock_(function () {
      var all = rows_('Payees').filter(function (x) { return String(x.active) !== 'false'; });
      var existing = p.id ? all.filter(function (x) { return x.id === p.id; })[0] : null;
      var taxId = digits_(p.taxId), name = str_(p.name, 200);
      var branch = str_(p.branch, 60);
      var dup = all.filter(function (x) {
        if (existing && x.id === existing.id) return false;
        return taxId ? (String(x.taxId) === taxId && String(x.branch || '') === branch) : x.name === name;
      })[0];
      if (dup) throw err_('มีรายชื่อนี้อยู่แล้ว: ' + dup.name, 'duplicate');
      var tagIds = validTags_(p.tags);
      var rec = {
        id: existing ? existing.id : Utilities.getUuid(), type: p.type === 'p' ? 'p' : 'j', name: name, taxId: taxId,
        branch: branch, address: str_(p.address, 400), tags: tagIds, defItem: cleanDefItem_(p.defItem),
        form: p.form === '' || p.form == null ? '' : num_(p.form), active: true,
        createdBy: existing ? existing.createdBy : user.id, createdAt: existing ? existing.createdAt : now_(),
        updatedAt: now_(), lastUsed: existing ? existing.lastUsed : ''
      };
      if (existing) update_('Payees', 'id', rec.id, rec); else append_('Payees', rec);
      log_(user, existing ? 'editPayee' : 'newPayee', rec.name);
      return cleanPayee_(rec);
    });
  },

  deletePayee: function (req, user) {
    return withLock_(function () {
      var p = rows_('Payees').filter(function (x) { return x.id === req.id; })[0];
      if (!p) throw err_('ไม่พบรายชื่อ');
      if (user.role !== 'admin' && p.createdBy !== user.id) throw err_('ลบได้เฉพาะรายชื่อที่คุณเพิ่มเอง', 'forbidden');
      update_('Payees', 'id', p.id, { active: false, updatedAt: now_() });
      log_(user, 'deletePayee', p.name);
      return true;
    });
  },

  /** ดาว (รายการโปรด) — แยกของแต่ละคน */
  setFavorite: function (req, user) {
    return withLock_(function () {
      var me = rows_('Users').filter(function (u) { return u.id === user.id; })[0];
      var favs = (me.favs || []).filter(function (id) { return id !== req.payeeId; });
      if (req.on) favs.unshift(String(req.payeeId));
      update_('Users', 'id', me.id, { favs: favs.slice(0, 200) });
      CacheService.getScriptCache().remove('sess_' + req.token);
      return favs;
    });
  },

  saveTag: function (req, user) {
    var t = req.tag || {};
    var name = str_(t.name, 40);
    if (!name) throw err_('ใส่ชื่อกลุ่ม/tag');
    return withLock_(function () {
      var all = rows_('Tags');
      var existing = t.id ? all.filter(function (x) { return x.id === t.id; })[0] : null;
      if (existing && user.role !== 'admin') throw err_('แก้ไขกลุ่มได้เฉพาะผู้ดูแลระบบ', 'forbidden');
      if (all.some(function (x) { return x.name === name && (!existing || x.id !== existing.id); })) throw err_('มีกลุ่มชื่อนี้แล้ว', 'duplicate');
      var color = TAG_COLORS.indexOf(t.color) >= 0 ? t.color : TAG_COLORS[all.length % TAG_COLORS.length];
      var rec = { id: existing ? existing.id : Utilities.getUuid(), name: name, color: color, createdAt: existing ? existing.createdAt : now_() };
      if (existing) update_('Tags', 'id', rec.id, rec); else append_('Tags', rec);
      log_(user, existing ? 'editTag' : 'newTag', name);
      return { id: rec.id, name: rec.name, color: rec.color };
    });
  },

  deleteTag: function (req, user) {
    return withLock_(function () {
      var t = rows_('Tags').filter(function (x) { return x.id === req.id; })[0];
      if (!t) throw err_('ไม่พบกลุ่ม');
      rows_('Payees').forEach(function (p) {
        if ((p.tags || []).indexOf(t.id) >= 0) update_('Payees', 'id', p.id, { tags: p.tags.filter(function (x) { return x !== t.id; }) });
      });
      deleteRow_('Tags', t._row);
      log_(user, 'deleteTag', t.name);
      return true;
    });
  },

  users: function () {
    return rows_('Users').map(cleanUser_);
  },

  saveUser: function (req, user) {
    var u = req.user || {};
    return withLock_(function () {
      var all = rows_('Users');
      var existing = u.id ? all.filter(function (x) { return x.id === u.id; })[0] : null;
      if (existing) {
        var patch = { name: str_(u.name || existing.name, 120), role: u.role === 'admin' ? 'admin' : 'user',
                      active: u.active === false ? false : true };
        if (existing.id === user.id && (patch.role !== 'admin' || !patch.active)) throw err_('ลดสิทธิ์หรือปิดบัญชีตัวเองไม่ได้');
        if (u.password) {
          if (String(u.password).length < 6) throw err_('รหัสผ่านอย่างน้อย 6 ตัว');
          patch.salt = Utilities.getUuid(); patch.passHash = hash_(String(u.password), patch.salt);
        }
        update_('Users', 'id', existing.id, patch);
        if (u.password || patch.active === false) killSessions_(existing.id);
        log_(user, 'editUser', existing.username);
        return cleanUser_(Object.assign ? Object.assign({}, existing, patch) : existing);
      }
      var nu = makeUser_(u.username, u.name, u.role === 'admin' ? 'admin' : 'user', u.password);
      if (all.some(function (x) { return x.username === nu.username; })) throw err_('ชื่อผู้ใช้นี้มีแล้ว', 'duplicate');
      append_('Users', nu);
      log_(user, 'newUser', nu.username);
      return cleanUser_(nu);
    });
  },

  changePassword: function (req, user) {
    var u = rows_('Users').filter(function (x) { return x.id === user.id; })[0];
    if (hash_(String(req.oldPassword || ''), u.salt) !== u.passHash) throw err_('รหัสผ่านเดิมไม่ถูกต้อง');
    if (String(req.newPassword || '').length < 6) throw err_('รหัสผ่านใหม่อย่างน้อย 6 ตัว');
    var salt = Utilities.getUuid();
    update_('Users', 'id', u.id, { salt: salt, passHash: hash_(String(req.newPassword), salt) });
    killSessions_(u.id, req.token);
    log_(user, 'changePassword', '');
    return true;
  },

  log: function () {
    var r = rows_('Log');
    return r.slice(Math.max(0, r.length - 200)).reverse().map(function (x) { delete x._row; return x; });
  },

  system: function () {
    var sh = ss_();
    return { version: VERSION, loader: typeof LOADER !== 'undefined' ? LOADER.info() : null,
             sheetUrl: sh.getUrl(), folderUrl: folder_().getUrl() };
  },

  /** ย้อน/เลือกเวอร์ชัน backend: ref = 'main' หรือ tag เช่น 'v1.0.0' */
  setCodeRef: function (req, user) {
    if (typeof LOADER === 'undefined') throw err_('ไม่ได้รันผ่าน Loader');
    var info = LOADER.setRef(String(req.ref || 'main'));
    log_(user, 'setCodeRef', String(req.ref));
    return info;
  }
};

/* ================= auth ================= */
function auth_(token) {
  if (!token) throw err_('กรุณาเข้าสู่ระบบ', 'auth');
  var cache = CacheService.getScriptCache();
  var hit = cache.get('sess_' + token);
  if (hit) return JSON.parse(hit);
  var s = rows_('Sessions').filter(function (r) { return r.token === token; })[0];
  if (!s || new Date(s.expires) < new Date()) throw err_('เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่', 'auth');
  var u = rows_('Users').filter(function (r) { return r.id === s.userId; })[0];
  if (!u || String(u.active) === 'false') throw err_('บัญชีถูกปิดใช้งาน', 'auth');
  var clean = cleanUser_(u);
  cache.put('sess_' + token, JSON.stringify(clean), 21600);
  return clean;
}
/** ส่งข้อมูลทั้งหมดกลับไปพร้อมการล็อกอิน — ประหยัดการเรียกอีกรอบ */
function withData_(sess, req) {
  if (req && req.withData) sess.data = API.bootstrap(req, sess.user);
  return sess;
}
function session_(u) {
  var token = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
  var exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  append_('Sessions', { token: token, userId: u.id, expires: exp, createdAt: now_() });
  // ล้างเซสชันที่หมดอายุทิ้งเป็นครั้งคราว
  if (Math.random() < 0.1) cleanupSessions_();
  return { token: token, expires: exp, user: cleanUser_(u) };
}
function killSessions_(userId, keepToken) {
  var cache = CacheService.getScriptCache();
  var rs = rows_('Sessions').filter(function (r) { return r.userId === userId && r.token !== keepToken; });
  for (var i = rs.length - 1; i >= 0; i--) { deleteRow_('Sessions', rs[i]._row); cache.remove('sess_' + rs[i].token); }
}
function cleanupSessions_() {
  var now = new Date();
  var rs = rows_('Sessions').filter(function (r) { return new Date(r.expires) < now; });
  for (var i = rs.length - 1; i >= 0; i--) deleteRow_('Sessions', rs[i]._row);
}
function makeUser_(username, name, role, password) {
  var uname = normUser_(username);
  if (!/^[a-z0-9._-]{3,30}$/.test(uname)) throw err_('ชื่อผู้ใช้ใช้ a-z 0-9 . _ - ยาว 3–30 ตัว');
  if (String(password || '').length < 6) throw err_('รหัสผ่านอย่างน้อย 6 ตัว');
  var salt = Utilities.getUuid();
  return { id: Utilities.getUuid(), username: uname, name: str_(name || uname, 120), role: role,
           passHash: hash_(String(password), salt), salt: salt, active: true, createdAt: now_(), lastLogin: '' };
}
function hash_(pw, salt) {
  var v = salt + '|' + pw;
  for (var i = 0; i < HASH_ROUNDS; i++) {
    v = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, v + '|' + salt, Utilities.Charset.UTF_8));
  }
  return v;
}
function normUser_(u) { return String(u || '').trim().toLowerCase(); }
function cleanUser_(u) {
  return { id: u.id, username: u.username, name: u.name, role: u.role, active: String(u.active) !== 'false',
           createdAt: u.createdAt, lastLogin: u.lastLogin, favs: Array.isArray(u.favs) ? u.favs : [] };
}

/* ================= data helpers ================= */
var SS_ = null;
function ss_() {
  if (SS_) return SS_;
  SS_ = SpreadsheetApp.getActiveSpreadsheet();
  if (!SS_) {
    var id = PropertiesService.getScriptProperties().getProperty('SHEET_ID');
    if (!id) throw err_('ไม่พบ Google Sheet — ต้องสร้าง Apps Script จากในชีต (ส่วนขยาย > Apps Script)');
    SS_ = SpreadsheetApp.openById(id);
  }
  return SS_;
}
// แคชภายในคำขอเดียว: อ่านแต่ละแท็บครั้งเดียว (ล้างเมื่อเขียน / เมื่อเข้า lock)
var SHEET_CACHE_ = {}, HEAD_ = {}, ROWS_ = {};
function sheet_(name) {
  if (SHEET_CACHE_[name]) return SHEET_CACHE_[name];
  var ss = ss_(), sh = ss.getSheetByName(name), cols = SCHEMA[name];
  var cache = CacheService.getScriptCache(), ck = 'schema_' + VERSION + '_' + name;
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    HEAD_[name] = cols.slice();
  } else if (!cache.get(ck)) {
    // ตรวจ/เพิ่มคอลัมน์ใหม่ ครั้งเดียวต่อเวอร์ชัน (จำไว้ 6 ชม.)
    var lastCol = Math.max(sh.getLastColumn(), 1);
    var head = sh.getRange(1, 1, 1, lastCol).getValues()[0].map(String);
    var missing = cols.filter(function (c) { return head.indexOf(c) < 0; });
    if (missing.length) sh.getRange(1, head.filter(String).length + 1, 1, missing.length).setValues([missing]).setFontWeight('bold');
    delete HEAD_[name];
  }
  cache.put(ck, '1', 21600);
  SHEET_CACHE_[name] = sh;
  return sh;
}
function headers_(name) {
  if (HEAD_[name]) return HEAD_[name];
  var sh = sheet_(name);
  HEAD_[name] = sh.getRange(1, 1, 1, Math.max(sh.getLastColumn(), 1)).getValues()[0].map(String);
  return HEAD_[name];
}
function rows_(name) {
  if (ROWS_[name]) return ROWS_[name];
  var vals = sheet_(name).getDataRange().getValues();
  var head = HEAD_[name] = vals[0].map(String);
  var out = [];
  for (var i = 1; i < vals.length; i++) {
    if (vals[i].join('') === '') continue;
    var o = { _row: i + 1 };
    for (var j = 0; j < head.length; j++) {
      if (!head[j]) continue;
      var v = vals[i][j];
      if (v instanceof Date) v = v.toISOString();
      if (JSON_FIELDS[head[j]]) { try { v = v ? JSON.parse(v) : (JSON_ARRAYS[head[j]] ? [] : {}); } catch (x) { v = JSON_ARRAYS[head[j]] ? [] : {}; } }
      o[head[j]] = v;
    }
    out.push(o);
  }
  ROWS_[name] = out;
  return out;
}
function toRow_(head, obj, base) {
  return head.map(function (h, j) {
    var v = obj.hasOwnProperty(h) ? obj[h] : (base ? base[j] : '');
    if (JSON_FIELDS[h] && typeof v !== 'string') v = JSON.stringify(v || (JSON_ARRAYS[h] ? [] : {}));
    if (v === undefined || v === null) v = '';
    // กันสูตรชีต (formula injection) และให้เลขที่/เลขภาษี/วันที่เป็นข้อความ
    if (typeof v === 'string' && /^[=+\-@]/.test(v)) v = "'" + v;
    if (typeof v === 'string' && (/^\d{4,}$/.test(v) || /^\d{4}-\d{2}-\d{2}/.test(v))) v = "'" + v;
    return v;
  });
}
function append_(name, obj) {
  var head = headers_(name);
  sheet_(name).appendRow(toRow_(head, obj));
  delete ROWS_[name];
}
function update_(name, key, id, patch) {
  var r = rows_(name).filter(function (x) { return x[key] === id; })[0];
  if (!r) throw err_('ไม่พบข้อมูล');
  var head = headers_(name);
  var base = head.map(function (h) { return r[h]; });
  sheet_(name).getRange(r._row, 1, 1, head.length).setValues([toRow_(head, patch, base)]);
  delete ROWS_[name];
}
function deleteRow_(name, row) { sheet_(name).deleteRow(row); delete ROWS_[name]; }
function withLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) throw err_('ระบบไม่ว่าง ลองใหม่อีกครั้ง', 'busy');
  ROWS_ = {}; // อ่านข้อมูลล่าสุดหลังได้ lock
  try { return fn(); } finally { lock.releaseLock(); }
}
function log_(user, action, detail) {
  try { append_('Log', { time: now_(), userId: user ? user.id : '', username: user ? user.username : '', action: action, detail: detail }); } catch (x) {}
}

/* ================= files (Drive) ================= */
function folder_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (x) {} }
  var f = DriveApp.createFolder('HugNa Files');
  props.setProperty('FOLDER_ID', f.getId());
  return f;
}
function saveImage_(dataUrl, name) {
  var m = /^data:(image\/(png|jpeg|webp));base64,(.+)$/.exec(String(dataUrl));
  if (!m) throw err_('รูปไม่ถูกต้อง');
  var bytes = Utilities.base64Decode(m[3]);
  if (bytes.length > 1500000) throw err_('รูปใหญ่เกินไป');
  var blob = Utilities.newBlob(bytes, m[1], name + '.' + (m[2] === 'jpeg' ? 'jpg' : m[2]));
  return folder_().createFile(blob).getId();
}

/* ================= docs ================= */
var DOC_TYPES = { expense: 'ใบเบิกเงิน', bill: 'ใบวางบิล/แจ้งหนี้/ใบเสร็จ', poa: 'หนังสือมอบอำนาจ' };
var BILL_SUB = { bn: 'BN', iv: 'IV', re: 'RE', qt: 'QT' };
function docPrefix_(type, subtype) { return type === 'expense' ? 'EXP' : type === 'poa' ? 'POA' : BILL_SUB[subtype]; }
/** เลขที่: PREFIX + YYYYMMDD (ค.ศ. ตามวันที่เอกสาร) + ลำดับ 3 หลักของวันนั้น เช่น EXP20261127001 (รันแยกตามบริษัท) */
function nextDocNo_(all, prefix, companyId, date) {
  var ymd = /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10).replace(/-/g, '') : Utilities.formatDate(new Date(), 'Asia/Bangkok', 'yyyyMMdd');
  var head = prefix + ymd, max = 0;
  all.forEach(function (x) {
    var no = String(x.no);
    if (x.companyId === companyId && no.indexOf(head) === 0 && /^\d+$/.test(no.slice(head.length))) max = Math.max(max, parseInt(no.slice(head.length), 10));
  });
  return head + ('00' + (max + 1)).slice(-Math.max(3, String(max + 1).length));
}
function docTitle_(type, data) {
  if (type === 'expense') return data.requester || '';
  if (type === 'bill') return (data.customer && data.customer.name) || '';
  if (type === 'poa') return (data.grantee && data.grantee.name) || '';
  return '';
}
/** ใบเบิกเงิน: ผู้ใช้ทั่วไปเห็นเฉพาะของตัวเอง */
function hiddenDocIds_(user) {
  var h = {}; if (user.role === 'admin') return h;
  rows_('Docs').forEach(function (d) { if (!canSeeDoc_(d, user)) h[d.id] = 1; });
  return h;
}
function canSeeDoc_(d, user) { return user.role === 'admin' || d.type !== 'expense' || d.createdBy === user.id; }
function cleanDoc_(d) {
  return { id: d.id, type: d.type, subtype: d.subtype || '', companyId: d.companyId, no: String(d.no), docDate: String(d.docDate || '').slice(0, 10),
           status: d.status, title: d.title, total: num_(d.total), data: d.data || {}, createdBy: d.createdBy, createdByName: d.createdByName,
           createdAt: d.createdAt, updatedAt: d.updatedAt };
}

/* ================= files ================= */
var FILE_KINDS = { idcard: 'บัตรประชาชน', invoice: 'Invoice', receipt: 'ใบเสร็จ (เบิกเงิน)', other: 'เอกสารอื่น' };
var FILE_MIMES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
function subfolder_(name) {
  var props = PropertiesService.getScriptProperties(), key = 'FOLDER_' + name, id = props.getProperty(key);
  if (id) { try { return DriveApp.getFolderById(id); } catch (x) {} }
  var parent = folder_(), it = parent.getFoldersByName(name);
  var f = it.hasNext() ? it.next() : parent.createFolder(name);
  props.setProperty(key, f.getId());
  return f;
}
function cleanFile_(f) {
  return { id: f.id, ownerType: f.ownerType, ownerId: f.ownerId, kind: f.kind, name: f.name, mime: f.mime, size: num_(f.size),
           createdBy: f.createdBy, createdByName: f.createdByName, createdAt: f.createdAt };
}

/* ================= payees ================= */
function cleanPayee_(p) {
  return { id: p.id, type: p.type === 'p' ? 'p' : 'j', name: p.name, taxId: String(p.taxId || ''), branch: String(p.branch || ''),
           address: p.address || '', tags: p.tags || [], defItem: p.defItem || {}, form: p.form === '' || p.form == null ? '' : num_(p.form),
           createdBy: p.createdBy, updatedAt: p.updatedAt, lastUsed: p.lastUsed || '' };
}
function validTags_(ids) {
  var known = {}; rows_('Tags').forEach(function (t) { known[t.id] = 1; });
  return (ids || []).map(String).filter(function (id, i, a) { return known[id] && a.indexOf(id) === i; });
}
function cleanDefItem_(d) {
  d = d || {};
  if (!d.cat && !d.desc && !d.rate) return {};
  return { cat: /^c(1|2|3|4a|4b|5|6)$/.test(d.cat) ? d.cat : 'c5', desc: str_(d.desc, 120), rate: num_(d.rate) };
}
/** ตอนบันทึกใบ: ผูกกับรายชื่อเดิม หรือสร้างรายชื่อใหม่ให้อัตโนมัติ */
function upsertPayee_(c, user) {
  var all = rows_('Payees').filter(function (x) { return String(x.active) !== 'false'; });
  var taxId = digits_(c.payeeTaxId), name = str_(c.payeeName, 200), branch = str_(c.payeeBranch, 60);
  var p = (c.payeeId && all.filter(function (x) { return x.id === c.payeeId; })[0]) ||
          (taxId && all.filter(function (x) { return String(x.taxId) === taxId && String(x.branch || '') === branch; })[0]) ||
          all.filter(function (x) { return x.name === name; })[0];
  if (p) {
    var patch = { lastUsed: now_() };
    if (!p.taxId && taxId) patch.taxId = taxId;
    if (!p.address && c.payeeAddress) patch.address = str_(c.payeeAddress, 400);
    update_('Payees', 'id', p.id, patch);
    return p.id;
  }
  var rec = { id: Utilities.getUuid(), type: c.payeeType === 'p' ? 'p' : 'j', name: name, taxId: taxId, branch: branch,
              address: str_(c.payeeAddress, 400), tags: [], defItem: {}, form: num_(c.form), active: true,
              createdBy: user.id, createdAt: now_(), updatedAt: now_(), lastUsed: now_() };
  append_('Payees', rec);
  return rec.id;
}

/* ================= misc ================= */
function nextNo_(all, companyId, book) {
  var max = 0;
  all.forEach(function (x) { if (x.companyId === companyId && String(x.book) === book) max = Math.max(max, parseInt(x.no, 10) || 0); });
  return ('000' + (max + 1)).slice(-Math.max(4, String(max + 1).length));
}
function snapCompany_(c) {
  return { type: c.type === 'p' ? 'p' : 'j', name: c.name, taxId: String(c.taxId), branch: c.branch, address: c.address, signer: c.signer, signerTitle: c.signerTitle };
}
function cleanCompany_(c) {
  return { id: c.id, type: c.type === 'p' ? 'p' : 'j', name: c.name, taxId: String(c.taxId || ''), branch: c.branch, address: c.address, signer: c.signer,
           signerTitle: c.signerTitle, sigFileId: c.sigFileId || '', stampFileId: c.stampFileId || '', updatedAt: c.updatedAt,
           phone: String(c.phone || ''), bankName: c.bankName || '', bankAccount: String(c.bankAccount || ''), bankAccountName: c.bankAccountName || '' };
}
function cleanCert_(c) {
  var o = {};
  SCHEMA.Certs.forEach(function (k) { o[k] = c[k]; });
  ['book', 'no', 'seq', 'payeeTaxId'].forEach(function (k) { o[k] = o[k] == null ? '' : String(o[k]); });
  o.issueDate = String(o.issueDate || '').slice(0, 10);
  o.useSig = String(o.useSig) !== 'false'; o.useStamp = String(o.useStamp) !== 'false';
  o.form = num_(o.form); o.payer = num_(o.payer);
  return o;
}
function err_(msg, code) { var e = new Error(msg); e.code = code || 'error'; return e; }
function now_() { return new Date().toISOString(); }
function num_(v) { var n = parseFloat(String(v == null ? '' : v).replace(/,/g, '')); return isNaN(n) ? 0 : n; }
function round2_(n) { return Math.round((n + 1e-9) * 100) / 100; }
function str_(v, max) { return String(v == null ? '' : v).trim().slice(0, max || 500); }
function digits_(v) { return String(v == null ? '' : v).replace(/\D/g, '').slice(0, 13); }
