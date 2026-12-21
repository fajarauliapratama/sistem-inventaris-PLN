const express = require('express');
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');
const multer = require('multer');
const xlsx = require('xlsx');
const format = require('pg-format');
require('dotenv').config();
const http = require('http'); 
const { Server } = require('socket.io');
const db = require('./db'); 

const app = express();
// Di belakang proxy hosting (mis. Render), alamat pengguna ada pada header X-Forwarded-For. Aktifkan dengan TRUST_PROXY=true.
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : false);
const port = process.env.PORT || 3000;

const server = http.createServer(app);
const io = new Server(server); // hanya satu asal (halaman dari server ini); CORS terbuka dihapus

// Header keamanan dasar
app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
});
app.use(express.json());

// Login dan logout admin
app.post('/api/login', (req, res) => {
    const ip = req.ip;
    if (terkunci(ip)) return res.status(429).json({ error: 'Terlalu banyak percobaan gagal. Coba lagi dalam 15 menit.' });
    const { password } = req.body || {};
    if (typeof password !== 'string' || !kataSandiBenar(password)) {
        catatGagal(ip);
        return res.status(401).json({ error: 'Kata sandi salah.' });
    }
    percobaanGagal.delete(ip);
    res.setHeader('Set-Cookie', `sesi=${buatTokenSesi()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${COOKIE_SECURE ? '; Secure' : ''}`);
    res.status(200).json({ pesan: 'Login berhasil' });
});
app.post('/api/logout', (req, res) => {
    res.setHeader('Set-Cookie', `sesi=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${COOKIE_SECURE ? '; Secure' : ''}`);
    res.status(200).json({ pesan: 'Logout berhasil' });
});

// Dashboard admin (beserta skripnya) hanya untuk admin yang sudah login. scanner.html terbuka untuk petugas.
const HALAMAN_TERLINDUNGI = new Set(['/', '/index.html', '/app.js']);
app.use((req, res, next) => {
    if (HALAMAN_TERLINDUNGI.has(req.path) && !sudahLogin(req)) {
        return res.redirect('/login.html?next=' + encodeURIComponent(req.originalUrl));
    }
    next();
});

// Satu-satunya rute API tanpa login: petugas mencatat barang keluar (dibatasi lajunya).
// Seluruh rute API lain hanya untuk admin yang sudah login.
app.use('/api', (req, res, next) => {
    if (req.method === 'POST' && req.path === '/transactions/outbound') return batasiOutbound(req, res, next);
    if (sudahLogin(req)) return next();
    res.status(401).json({ error: 'Belum login.' });
});

// Koneksi Socket.IO (dipakai dashboard) juga hanya untuk admin
io.use((socket, next) => {
    if (tokenValid(bacaCookie(socket.request.headers.cookie).sesi)) return next();
    next(new Error('unauthorized'));
});

// TAHAP 4: pustaka frontend dilayani dari server sendiri, jadi tidak membutuhkan internet
const nm = (...p) => path.join(__dirname, 'node_modules', ...p);
app.use('/vendor/bootstrap', express.static(nm('bootstrap', 'dist')));
app.use('/vendor/bootstrap-icons', express.static(nm('bootstrap-icons', 'font')));
app.use('/vendor/html5-qrcode', express.static(nm('html5-qrcode')));
app.use(express.static(path.join(__dirname, 'public')));

const upload = multer({ storage: multer.memoryStorage() });

// ===== TAHAP 3: autentikasi satu kata sandi admin (tanpa tabel pengguna) =====
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) {
    console.error('❌ ADMIN_PASSWORD belum diatur pada file .env. Server dihentikan.');
    process.exit(1);
}
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) console.warn('⚠️ SESSION_SECRET belum diatur; sesi login hilang setiap server dinyalakan ulang.');
const SESSION_MS = 8 * 60 * 60 * 1000; // satu hari kerja
const COOKIE_SECURE = process.env.COOKIE_SECURE === 'true'; // aktifkan hanya jika server diakses lewat HTTPS

function hashTeks(teks) { return crypto.createHash('sha256').update(String(teks)).digest(); }
function kataSandiBenar(masukan) { return crypto.timingSafeEqual(hashTeks(masukan), hashTeks(ADMIN_PASSWORD)); }
function tandatangan(exp) { return crypto.createHmac('sha256', SESSION_SECRET).update(String(exp)).digest('hex'); }
function buatTokenSesi() { const exp = Date.now() + SESSION_MS; return `${exp}.${tandatangan(exp)}`; }
function tokenValid(token) {
    if (typeof token !== 'string') return false;
    const [exp, sig] = token.split('.');
    if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
    const a = Buffer.from(sig), b = Buffer.from(tandatangan(exp));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function bacaCookie(header) {
    const hasil = {};
    String(header || '').split(';').forEach(bagian => {
        const i = bagian.indexOf('=');
        if (i <= 0) return;
        try { hasil[bagian.slice(0, i).trim()] = decodeURIComponent(bagian.slice(i + 1).trim()); } catch (e) { /* abaikan cookie rusak */ }
    });
    return hasil;
}
function sudahLogin(req) { return tokenValid(bacaCookie(req.headers.cookie).sesi); }

// Pembatas percobaan login: 5 kali gagal dari satu alamat, terkunci 15 menit
const percobaanGagal = new Map();
const MAKS_GAGAL = 5, KUNCI_MS = 15 * 60 * 1000;
function terkunci(ip) {
    const c = percobaanGagal.get(ip);
    if (!c || !c.sampai) return false;
    if (c.sampai <= Date.now()) { percobaanGagal.delete(ip); return false; }
    return true;
}
function catatGagal(ip) {
    const c = percobaanGagal.get(ip) || { jumlah: 0, sampai: 0 };
    c.jumlah++;
    if (c.jumlah >= MAKS_GAGAL) c.sampai = Date.now() + KUNCI_MS;
    percobaanGagal.set(ip, c);
}
// Pembatas laju untuk rute barang keluar yang terbuka bagi petugas (tanpa login): 30 permintaan per menit per alamat
const permintaanOutbound = new Map();
const MAKS_OUTBOUND = 30, JENDELA_MS = 60 * 1000;
function batasiOutbound(req, res, next) {
    const ip = req.ip, sekarang = Date.now();
    let c = permintaanOutbound.get(ip);
    if (!c || c.mulai + JENDELA_MS < sekarang) { c = { mulai: sekarang, jumlah: 0 }; permintaanOutbound.set(ip, c); }
    c.jumlah++;
    if (c.jumlah > MAKS_OUTBOUND) return res.status(429).json({ error: 'Terlalu banyak permintaan. Coba lagi sebentar lagi.' });
    next();
}
setInterval(() => {
    const batas = Date.now() - JENDELA_MS;
    for (const [ip, c] of permintaanOutbound) if (c.mulai < batas) permintaanOutbound.delete(ip);
}, JENDELA_MS).unref();
// ===== AKHIR PEMBANTU AUTENTIKASI =====

// ===== TAHAP 1: validasi masukan di sisi server =====
const MAX_QTY = 1000000;

// Mengembalikan bilangan bulat dari angka atau string digit; selain itu NaN.
function bilanganBulat(nilai) {
    if (typeof nilai === 'number') return Number.isInteger(nilai) ? nilai : NaN;
    if (typeof nilai === 'string' && /^-?\d+$/.test(nilai.trim())) return parseInt(nilai.trim(), 10);
    return NaN;
}

// ===== TAHAP 2: kode barang dibentuk dari nama barang, bukan dari nomor urut MIU =====
// Contoh: "Pembersih Dasbor & Interior" -> CHM-PEMBERSIH-DASBOR-DAN-INTERIOR
function buatSku(nama) {
    const slug = String(nama || '').toUpperCase().replace(/&/g, ' DAN ').replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 200);
    return slug ? `CHM-${slug}` : '';
}

// ===== TAHAP 7: nama barang yang dianggap sama (sinonim) disatukan ke satu nama baku =====
// Kunci: nama dalam huruf besar tanpa tanda baca. Tambahkan pasangan baru di sini bila ada nama lain yang sama barangnya.
const ALIAS_NAMA = {
    'SABUN PEMBERSIH MOBIL': 'Sabun Pembersih Mobil',
    'SHAMPO MOBIL': 'Sabun Pembersih Mobil',
    'SAMPO MOBIL': 'Sabun Pembersih Mobil',
    'SHAMPOO MOBIL': 'Sabun Pembersih Mobil',
    'SHAMPO': 'Sabun Pembersih Mobil',
    'SAMPO': 'Sabun Pembersih Mobil',
    'SHAMPOO': 'Sabun Pembersih Mobil',
};
function namaBaku(nama) {
    const bersih = String(nama || '').trim().replace(/\s+/g, ' ');
    const kunci = bersih.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
    return ALIAS_NAMA[kunci] || bersih;
}

const HEADER_BUKAN_VENDOR = new Set(['NO', 'NOMOR', '#', 'KODE', 'SKU', 'BARCODE', 'VENDOR', 'NAMA VENDOR']);

// Mendeteksi baris header tabel Excel (baik header awal maupun header blok vendor berikutnya seperti MIU / HPI)
function deteksiHeader(row) {
    if (!Array.isArray(row)) return null;
    const atas = [];
    for (let j = 0; j < row.length; j++) {
        atas[j] = String(row[j] || '').trim().toUpperCase();
    }
    const idxUraian = atas.indexOf('URAIAN');
    if (idxUraian === -1) return null;
    const idxJumlah = atas.indexOf('JUMLAH');
    const idxMasa = atas.indexOf('MASA PAKAI');
    const idxPeriode = atas.indexOf('PERIODE');
    const idxKet = atas.indexOf('KET');
    let idxVendor = -1;
    for (let j = 0; j < atas.length; j++) {
        if (atas[j] === 'VENDOR' || atas[j] === 'NAMA VENDOR') { idxVendor = j; break; }
    }
    if (idxJumlah === -1 && idxMasa === -1 && idxPeriode === -1) return null;

    // Pada format monitoring Excel, nama vendor (mis. MIU, HPI) tertulis pada header kolom pertama sebelum URAIAN
    let idxMiu = -1;
    let vendorHeader = '';
    for (let j = idxUraian - 1; j >= 0; j--) {
        if (atas[j] !== '') {
            idxMiu = j;
            if (!HEADER_BUKAN_VENDOR.has(atas[j])) {
                vendorHeader = String(row[j]).trim().slice(0, 255);
            }
            break;
        }
    }
    return {
        cols: { miu: idxMiu, uraian: idxUraian, jumlah: idxJumlah, masa: idxMasa, periode: idxPeriode, ket: idxKet, vendor: idxVendor },
        vendorHeader
    };
}

// Menyatukan barang lama di basis data yang namanya termasuk sinonim di ALIAS_NAMA (mis. Shampo Mobil -> Sabun Pembersih Mobil)
async function gabungkanAliasDatabase() {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const semua = await client.query(`
            SELECT id, sku_barcode, name, stock_quantity, masa_pakai, periode, keterangan, vendor, updated_at
            FROM items
            ORDER BY updated_at ASC, id ASC
        `);

        const perluGabung = semua.rows.filter(r => {
            const baku = namaBaku(r.name);
            const skuBaku = buatSku(baku);
            return skuBaku && (r.sku_barcode !== skuBaku || r.name !== baku);
        });

        for (const lama of perluGabung) {
            const namaTujuan = namaBaku(lama.name);
            const skuTujuan = buatSku(namaTujuan);

            if (lama.sku_barcode === skuTujuan) {
                await client.query(`UPDATE items SET name = $1 WHERE id = $2`, [namaTujuan, lama.id]);
                continue;
            }

            const targetRes = await client.query(
                `SELECT id, sku_barcode, name, stock_quantity, masa_pakai, periode, keterangan, vendor, updated_at
                 FROM items WHERE sku_barcode = $1 FOR UPDATE`,
                [skuTujuan]
            );
            const lamaTerkunciRes = await client.query(
                `SELECT id, sku_barcode, name, stock_quantity, masa_pakai, periode, keterangan, vendor, updated_at
                 FROM items WHERE id = $1 FOR UPDATE`,
                [lama.id]
            );
            if (lamaTerkunciRes.rowCount === 0) continue;
            const src = lamaTerkunciRes.rows[0];

            // Pindahkan pencatatan import_rows agar unggahan ulang Excel tidak menggandakan stok
            await client.query(
                `INSERT INTO import_rows (sku_barcode, periode, jumlah, imported_at)
                 SELECT $1, periode, jumlah, imported_at FROM import_rows WHERE sku_barcode = $2
                 ON CONFLICT (sku_barcode, periode) DO NOTHING`,
                [skuTujuan, src.sku_barcode]
            );
            await client.query(`DELETE FROM import_rows WHERE sku_barcode = $1`, [src.sku_barcode]);

            // Selaraskan histori transaksi dengan SKU dan nama baku
            await client.query(
                `UPDATE transactions SET sku_barcode = $1, item_name = $2 WHERE sku_barcode = $3`,
                [skuTujuan, namaTujuan, src.sku_barcode]
            );

            if (targetRes.rowCount === 0) {
                await client.query(
                    `UPDATE items SET sku_barcode = $1, name = $2 WHERE id = $3`,
                    [skuTujuan, namaTujuan, src.id]
                );
            } else {
                const dst = targetRes.rows[0];
                const srcLebihBaru = new Date(src.updated_at).getTime() > new Date(dst.updated_at).getTime()
                    || (new Date(src.updated_at).getTime() === new Date(dst.updated_at).getTime() && src.id > dst.id);
                const terbaru = srcLebihBaru ? src : dst;
                const lamaRow = srcLebihBaru ? dst : src;

                const pilih = (a, b) => (a !== null && a !== undefined && String(a).trim() !== '' ? a : (b ?? ''));
                await client.query(
                    `UPDATE items SET
                        name = $1,
                        stock_quantity = $2,
                        masa_pakai = $3,
                        periode = $4,
                        keterangan = $5,
                        vendor = NULLIF($6, ''),
                        updated_at = $7
                     WHERE id = $8`,
                    [
                        namaTujuan,
                        (dst.stock_quantity || 0) + (src.stock_quantity || 0),
                        pilih(terbaru.masa_pakai, lamaRow.masa_pakai),
                        pilih(terbaru.periode, lamaRow.periode),
                        pilih(terbaru.keterangan, lamaRow.keterangan),
                        pilih(terbaru.vendor, lamaRow.vendor),
                        terbaru.updated_at,
                        dst.id
                    ]
                );
                await client.query(`DELETE FROM items WHERE id = $1`, [src.id]);
            }
            console.log(`🔄 Barang '${src.name}' (${src.sku_barcode}) digabungkan ke '${namaTujuan}' (${skuTujuan}).`);
        }

        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Gagal menggabungkan sinonim barang:', err);
    } finally {
        client.release();
    }
}

function teksBersih(nilai, maks) {
    if (nilai === undefined || nilai === null) return '';
    return String(nilai).trim().slice(0, maks);
}

async function siapkanDatabase() {
    try {
        // 1. MEMBUAT TABEL UTAMA (ITEMS)
        await db.query(`
            CREATE TABLE IF NOT EXISTS items (
                id SERIAL PRIMARY KEY,
                sku_barcode VARCHAR(255) UNIQUE,
                name VARCHAR(255),
                stock_quantity INTEGER DEFAULT 0,
                unit VARCHAR(50),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // 2. MENAMBAHKAN KOLOM DETAIL
        await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS masa_pakai VARCHAR(255);`);
        await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS periode VARCHAR(255);`);
        await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS keterangan TEXT;`);
        await db.query(`ALTER TABLE items ADD COLUMN IF NOT EXISTS vendor VARCHAR(255);`);
        
        // 2b. PENCATAT BARIS EXCEL YANG SUDAH DIIMPOR (mencegah unggahan berulang menggandakan stok)
        await db.query(`
            CREATE TABLE IF NOT EXISTS import_rows (
                sku_barcode VARCHAR(255) NOT NULL,
                periode VARCHAR(255) NOT NULL DEFAULT '',
                jumlah INTEGER,
                imported_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                PRIMARY KEY (sku_barcode, periode)
            );
        `);

        // 3. MEMBUAT TABEL HISTORI TRANSAKSI (tidak lagi dihapus saat server dinyalakan ulang)
        await db.query(`
            CREATE TABLE IF NOT EXISTS transactions (
                id SERIAL PRIMARY KEY,
                sku_barcode VARCHAR(255),
                item_name VARCHAR(255),
                quantity_taken INTEGER,
                reference_number VARCHAR(255),
                transaction_type VARCHAR(50) DEFAULT 'KELUAR',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        
        await gabungkanAliasDatabase();
        console.log("✅ Struktur Database di Internet sudah siap sepenuhnya!");
    } catch (err) { 
        console.error("Error Database:", err); 
    }
}
siapkanDatabase();

io.on('connection', (socket) => {});

// 1. MENGAMBIL DATA BARANG
app.get('/api/items', async (req, res) => {
    try {
        const query = `SELECT id, sku_barcode, name, stock_quantity, masa_pakai, periode, keterangan, vendor FROM items ORDER BY name ASC`;
        const result = await db.query(query);
        res.status(200).json({ data: result.rows });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 2. MENGAMBIL HISTORI TRANSAKSI (dengan halaman)
app.get('/api/transactions', async (req, res) => {
    try {
        const halaman = Math.max(1, parseInt(req.query.halaman, 10) || 1);
        const perHalaman = Math.min(100, Math.max(1, parseInt(req.query.per_halaman, 10) || 20));
        const hitung = await db.query('SELECT COUNT(*)::int AS total FROM transactions');
        const total = hitung.rows[0].total;
        const query = `SELECT sku_barcode, item_name, quantity_taken, reference_number, transaction_type, created_at FROM transactions ORDER BY created_at DESC, id DESC LIMIT $1 OFFSET $2`;
        const result = await db.query(query, [perHalaman, (halaman - 1) * perHalaman]);
        res.status(200).json({
            data: result.rows, total, halaman, per_halaman: perHalaman,
            total_halaman: Math.max(1, Math.ceil(total / perHalaman))
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 2b. GAMBAR QR CODE (dibuat di server; alamat dasar dari BASE_URL di .env, bukan dari peramban)
app.get('/api/qr', async (req, res) => {
    const sku = typeof req.query.sku === 'string' ? req.query.sku.trim() : '';
    if (!sku || sku.length > 255) return res.status(400).json({ error: 'SKU tidak valid.' });
    const dasar = (process.env.BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
    try {
        const png = await QRCode.toBuffer(`${dasar}/scanner.html?sku=${encodeURIComponent(sku)}`, {
            type: 'png', width: 300, margin: 1, errorCorrectionLevel: 'M'
        });
        res.type('png').send(png);
    } catch (err) { res.status(500).json({ error: 'Gagal membuat QR Code.' }); }
});

// 3. MENAMBAH MANUAL (Barang Masuk)
app.post('/api/items', async (req, res) => {
    try {
        const { uraian, jumlah, masa_pakai, periode, ket, vendor } = req.body;
        const uraianBersih = namaBaku(teksBersih(uraian, 255));
        if (!uraianBersih) return res.status(400).json({ error: 'Uraian barang wajib diisi.' });
        const sku_barcode = buatSku(uraianBersih);
        if (!sku_barcode) return res.status(400).json({ error: 'Uraian harus memuat huruf atau angka.' });
        const qty = (jumlah === undefined || jumlah === null || String(jumlah).trim() === '') ? 0 : bilanganBulat(jumlah);
        if (!Number.isInteger(qty) || qty < 0 || qty > MAX_QTY) {
            return res.status(400).json({ error: 'Jumlah harus bilangan bulat tidak negatif.' });
        }
        
        // Nama sama (kode sama): stok ditambah; masa pakai, periode, keterangan, dan vendor diperbarui bila diisi
        const query = `
            INSERT INTO items (sku_barcode, name, stock_quantity, masa_pakai, periode, keterangan, vendor, unit) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, 'Pcs') 
            ON CONFLICT (sku_barcode) DO UPDATE SET 
                stock_quantity = items.stock_quantity + EXCLUDED.stock_quantity,
                masa_pakai = COALESCE(NULLIF(EXCLUDED.masa_pakai, ''), items.masa_pakai),
                periode = COALESCE(NULLIF(EXCLUDED.periode, ''), items.periode),
                keterangan = COALESCE(NULLIF(EXCLUDED.keterangan, ''), items.keterangan),
                vendor = COALESCE(NULLIF(EXCLUDED.vendor, ''), items.vendor),
                updated_at = CURRENT_TIMESTAMP
            RETURNING *
        `;
        await db.query(query, [sku_barcode, uraianBersih, qty, teksBersih(masa_pakai, 255), teksBersih(periode, 255), teksBersih(ket, 2000), teksBersih(vendor, 255)]);
        
        if (qty > 0) {
            await db.query(`INSERT INTO transactions (sku_barcode, item_name, quantity_taken, reference_number, transaction_type) VALUES ($1, $2, $3, $4, 'MASUK')`, 
            [sku_barcode, uraianBersih, qty, 'Input Manual']);
        }
        
        io.emit('stok_berubah'); 
        res.status(201).json({ pesan: 'Sukses!' });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 4. MENGHAPUS BARANG
app.delete('/api/items/:sku', async (req, res) => {
    const client = await db.connect();
    try {
        const { sku } = req.params;
        await client.query('BEGIN');
        const result = await client.query('DELETE FROM items WHERE sku_barcode = $1 RETURNING *', [sku]);
        if (result.rowCount === 0) throw new Error('Data tidak ditemukan!');
        await client.query('COMMIT');
        io.emit('stok_berubah');
        res.status(200).json({ pesan: 'Terhapus!' });
    } catch (error) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: error.message });
    } finally { client.release(); }
});

// 5. UPLOAD EXCEL (Barang Masuk Massal)
app.post('/api/items/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'File tidak ditemukan!' });
    const client = await db.connect(); 
    try {
        const workbook = xlsx.read(req.file.buffer, { type: 'buffer' });
        const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
        const rows = xlsx.utils.sheet_to_json(firstSheet, { header: 1 });
        let cols = { miu: -1, uraian: -1, jumlah: -1, masa: -1, periode: -1, ket: -1, vendor: -1 };
        let vendorAktif = '';
        const barisExcel = {}; // kunci: SKU|periode

        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];
            if (!Array.isArray(row)) continue;

            // Deteksi baris header (header awal maupun pergantian blok vendor, mis. MIU -> HPI)
            const header = deteksiHeader(row);
            if (header) {
                cols = header.cols;
                vendorAktif = header.vendorHeader;
                continue;
            }

            if (cols.uraian !== -1 && row[cols.uraian] !== undefined && row[cols.uraian] !== null) {
                const penanda = cols.miu !== -1 ? String(row[cols.miu] ?? '').trim().toUpperCase() : '';
                if (cols.miu !== -1 && (penanda === '' || penanda === 'TOTAL')) continue;
                const namaVal = namaBaku(String(row[cols.uraian]));
                const sku = buatSku(namaVal);
                if (!sku) continue;
                const stok = parseInt(row[cols.jumlah]) || 0;
                if (stok < 0 || stok > MAX_QTY) return res.status(400).json({ error: `Jumlah tidak valid pada baris ${i + 1} berkas.` });
                const masaVal = cols.masa !== -1 && row[cols.masa] !== undefined ? String(row[cols.masa]).trim() : '';
                const periodeVal = cols.periode !== -1 && row[cols.periode] !== undefined ? String(row[cols.periode]).trim() : '';
                const ketVal = cols.ket !== -1 && row[cols.ket] !== undefined ? String(row[cols.ket]).trim() : '';
                const vendorKolom = cols.vendor !== -1 && row[cols.vendor] !== undefined ? String(row[cols.vendor]).trim().slice(0, 255) : '';
                const vendorVal = vendorKolom || vendorAktif;

                const kunci = `${sku}|${periodeVal}`;
                if (barisExcel[kunci]) {
                    barisExcel[kunci].stok += stok;
                    if (masaVal !== '') barisExcel[kunci].masa = masaVal;
                    if (ketVal !== '') barisExcel[kunci].ket = ketVal;
                    if (vendorVal !== '') barisExcel[kunci].vendor = vendorVal;
                } else {
                    barisExcel[kunci] = { sku, name: namaVal, stok, masa: masaVal, periode: periodeVal, ket: ketVal, vendor: vendorVal };
                }
            }
        }
        
        const daftarBaris = Object.values(barisExcel);
        if (daftarBaris.length === 0) return res.status(400).json({ error: 'Data tidak terbaca.' });

        // Simpan vendor terakhir per barang dari berkas Excel (untuk melengkapi barang yang kolom vendornya masih kosong)
        const vendorTerakhir = {};
        daftarBaris.forEach(b => {
            if (b.vendor !== '') vendorTerakhir[b.sku] = b.vendor;
        });
        
        await client.query('BEGIN');

        // Hanya baris (SKU + periode) yang belum pernah diimpor yang ditambahkan ke stok
        const catatImpor = format(`INSERT INTO import_rows (sku_barcode, periode, jumlah) VALUES %L ON CONFLICT (sku_barcode, periode) DO NOTHING RETURNING sku_barcode, periode`,
            daftarBaris.map(b => [b.sku, b.periode, b.stok]));
        const hasilImpor = await client.query(catatImpor);
        const kunciBaru = new Set(hasilImpor.rows.map(r => `${r.sku_barcode}|${r.periode}`));
        const barisBaru = daftarBaris.filter(b => kunciBaru.has(`${b.sku}|${b.periode}`));
        const dilewati = daftarBaris.length - barisBaru.length;

        if (barisBaru.length === 0) {
            let vendorDiisi = 0;
            for (const [sku, vendor] of Object.entries(vendorTerakhir)) {
                const upd = await client.query(
                    `UPDATE items SET vendor = $1, updated_at = CURRENT_TIMESTAMP WHERE sku_barcode = $2 AND COALESCE(NULLIF(TRIM(vendor), ''), '') = ''`,
                    [vendor, sku]
                );
                vendorDiisi += upd.rowCount;
            }
            if (vendorDiisi > 0) {
                await client.query('COMMIT');
                io.emit('stok_berubah');
                return res.status(200).json({ pesan: `Tidak ada baris baru. Vendor dilengkapi untuk ${vendorDiisi} barang.`, baru: 0, dilewati, vendor_diisi: vendorDiisi });
            }
            await client.query('ROLLBACK');
            return res.status(200).json({ pesan: 'Tidak ada baris baru. Seluruh baris pada berkas sudah pernah diunggah.', baru: 0, dilewati });
        }

        const tambah = {};
        barisBaru.forEach(b => {
            if (!tambah[b.sku]) tambah[b.sku] = { name: b.name, stok: 0, masa: '', periode: '', ket: '', vendor: '' };
            tambah[b.sku].stok += b.stok;
            if (b.masa !== '') tambah[b.sku].masa = b.masa;
            if (b.periode !== '') tambah[b.sku].periode = b.periode;
            if (b.ket !== '') tambah[b.sku].ket = b.ket;
            if (b.vendor !== '') tambah[b.sku].vendor = b.vendor;
        });
        const skuList = Object.keys(tambah);

        const sqlQuery = format(`INSERT INTO items (sku_barcode, name, stock_quantity, masa_pakai, periode, keterangan, vendor, unit) VALUES %L
            ON CONFLICT (sku_barcode) DO UPDATE SET
                stock_quantity = items.stock_quantity + EXCLUDED.stock_quantity,
                vendor = COALESCE(NULLIF(EXCLUDED.vendor, ''), items.vendor),
                masa_pakai = COALESCE(NULLIF(EXCLUDED.masa_pakai, ''), items.masa_pakai),
                periode = COALESCE(NULLIF(EXCLUDED.periode, ''), items.periode),
                keterangan = COALESCE(NULLIF(EXCLUDED.keterangan, ''), items.keterangan),
                updated_at = CURRENT_TIMESTAMP`,
            skuList.map(k => [k, tambah[k].name, tambah[k].stok, tambah[k].masa, tambah[k].periode, tambah[k].ket, tambah[k].vendor, 'Pcs']));
        await client.query(sqlQuery);

        for (const [sku, vendor] of Object.entries(vendorTerakhir)) {
            await client.query(
                `UPDATE items SET vendor = $1 WHERE sku_barcode = $2 AND COALESCE(NULLIF(TRIM(vendor), ''), '') = ''`,
                [vendor, sku]
            );
        }
        
        const historyValues = skuList.filter(k => tambah[k].stok > 0).map(k => [k, tambah[k].name, tambah[k].stok, 'Upload Excel', 'MASUK']);
        if (historyValues.length > 0) {
            const historyQuery = format(`INSERT INTO transactions (sku_barcode, item_name, quantity_taken, reference_number, transaction_type) VALUES %L`, historyValues);
            await client.query(historyQuery);
        }

        await client.query('COMMIT');
        io.emit('stok_berubah');
        res.status(200).json({ pesan: `Upload sukses! ${barisBaru.length} baris baru ditambahkan, ${dilewati} baris dilewati karena sudah pernah diunggah.`, baru: barisBaru.length, dilewati });
    } catch (error) {
        await client.query('ROLLBACK');
        res.status(500).json({ error: `Gagal Server: ${error.message}` });
    } finally { client.release(); }
});

// 6. TRANSAKSI OUTBOUND (Barang Keluar via Scanner)
app.post('/api/transactions/outbound', async (req, res) => {
    const { sku_barcode, quantity_taken: jumlahMentah, reference_number: referensiMentah } = req.body || {};
    if (typeof sku_barcode !== 'string' || sku_barcode.trim() === '') {
        return res.status(400).json({ error: 'SKU barang wajib diisi.' });
    }
    const quantity_taken = bilanganBulat(jumlahMentah);
    if (!Number.isInteger(quantity_taken) || quantity_taken < 1 || quantity_taken > MAX_QTY) {
        return res.status(400).json({ error: 'Jumlah harus bilangan bulat positif.' });
    }
    const reference_number = teksBersih(referensiMentah, 255);

    const client = await db.connect();
    try {
        await client.query('BEGIN');
        
        // FOR UPDATE mengunci baris barang sampai transaksi selesai, sehingga dua pengeluaran bersamaan diproses berurutan
        const itemResult = await client.query('SELECT id, name, stock_quantity FROM items WHERE sku_barcode = $1 FOR UPDATE', [sku_barcode.trim()]);
        if (itemResult.rowCount === 0) throw new Error('Barang tidak ditemukan!');
        
        const item = itemResult.rows[0];
        if (item.stock_quantity < quantity_taken) throw new Error('Stok tidak cukup!');
        
        await client.query('UPDATE items SET stock_quantity = stock_quantity - $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [quantity_taken, item.id]);
        
        await client.query(`INSERT INTO transactions (sku_barcode, item_name, quantity_taken, reference_number, transaction_type) VALUES ($1, $2, $3, $4, 'KELUAR')`, 
        [sku_barcode.trim(), item.name, quantity_taken, reference_number || '-']);

        await client.query('COMMIT');
        io.emit('stok_berubah');
        res.status(200).json({ pesan: 'Sukses' });
    } catch (error) {
        await client.query('ROLLBACK');
        res.status(400).json({ error: error.message });
    } finally { client.release(); }
});

server.listen(port, () => { console.log(`Server nyala di port ${port}`); });