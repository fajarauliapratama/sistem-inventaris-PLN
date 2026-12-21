const API_URL = '/api';

// Menentukan kategori gudang aktif dari parameter URL (?kategori=cs atau default chemical)
const KATEGORI_AKTIF = (new URLSearchParams(window.location.search).get('kategori') || 'chemical').toLowerCase() === 'cs' ? 'cs' : 'chemical';
const LABEL_KATEGORI = KATEGORI_AKTIF === 'cs' ? 'CS' : 'Chemical';

document.title = `Sistem Inventaris PLN - ${LABEL_KATEGORI}`;
document.getElementById('judulInputManual').textContent = `Input Manual ${LABEL_KATEGORI}`;
document.getElementById('judulTabelStok').textContent = `Daftar Monitoring ${LABEL_KATEGORI} Terkini`;
const navAktif = document.getElementById(KATEGORI_AKTIF === 'cs' ? 'navCs' : 'navChemical');
if (navAktif) navAktif.classList.add('active', 'fw-bold', 'text-primary');
const navScanner = document.getElementById('navScanner');
if (navScanner) navScanner.href = `scanner.html?kategori=${encodeURIComponent(KATEGORI_AKTIF)}`;

// TAHAP 3: semua teks dari basis data dibersihkan sebelum dimasukkan ke HTML
function escapeHtml(nilai) {
    return String(nilai === undefined || nilai === null ? '' : nilai)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// Semua permintaan API lewat sini. Jika sesi habis (401), pengguna diarahkan ke halaman login.
async function apiFetch(url, opsi) {
    const response = await fetch(url, opsi);
    if (response.status === 401) {
        window.location.href = '/login.html?next=' + encodeURIComponent(window.location.pathname + window.location.search);
        return new Promise(() => {}); // halaman sedang berpindah; hentikan alur di sini
    }
    return response;
}

// 1. MUAT DATA TABEL STOK
async function loadItems() {
    try {
        const response = await apiFetch(`${API_URL}/items?kategori=${encodeURIComponent(KATEGORI_AKTIF)}`);
        const result = await response.json();
        const tbody = document.getElementById('tableBody');
        tbody.innerHTML = ''; 

        if (result.data.length === 0) {
            tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted py-4">Belum ada data barang ${escapeHtml(LABEL_KATEGORI)}. Silakan upload Excel/PDF atau input manual.</td></tr>`;
            return;
        }

        result.data.forEach(item => {
            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td class="ps-4 fw-semibold">${escapeHtml(item.vendor || '-')}</td>
                <td class="fw-bold text-dark">${escapeHtml(item.name)}</td>
                <td class="text-center"><span class="stock-highlight">${escapeHtml(item.stock_quantity)}</span></td>
                <td>${escapeHtml(item.masa_pakai || '-')}</td>
                <td>${escapeHtml(item.periode || '-')}</td>
                <td><small class="text-muted">${escapeHtml(item.keterangan || '-')}</small></td>
                <td class="text-center text-nowrap">
                    <button class="btn btn-sm btn-outline-primary me-1" data-aksi="qr" data-sku="${escapeHtml(item.sku_barcode)}" data-nama="${escapeHtml(item.name)}" title="Cetak QR Code">
                        <i class="bi bi-qr-code"></i> QR
                    </button>
                    <button class="btn btn-sm btn-outline-danger" data-aksi="hapus" data-sku="${escapeHtml(item.sku_barcode)}" title="Hapus Data">
                        <i class="bi bi-trash"></i>
                    </button>
                </td>
            `;
            tbody.appendChild(tr);
        });
    } catch (error) {
        document.getElementById('tableBody').innerHTML = 
            '<tr><td colspan="7" class="text-center text-danger">Gagal terhubung ke server backend!</td></tr>';
    }
}

// Tombol QR dan hapus ditangani lewat satu pendengar (tanpa onclick yang memuat teks data)
document.getElementById('tableBody').addEventListener('click', (event) => {
    const tombol = event.target.closest('button[data-aksi]');
    if (!tombol) return;
    if (tombol.dataset.aksi === 'qr') cetakQR(tombol.dataset.sku, tombol.dataset.nama);
    else if (tombol.dataset.aksi === 'hapus') hapusBarang(tombol.dataset.sku);
});

// 2. MUAT DATA HISTORI (20 transaksi per halaman)
let riwayatHalaman = 1;

function aturKontrolRiwayat(result) {
    document.getElementById('infoRiwayat').textContent = result.total === 0
        ? '' : `Halaman ${result.halaman} dari ${result.total_halaman} (${result.total} transaksi)`;
    document.getElementById('btnRiwayatSebelumnya').disabled = result.halaman <= 1;
    document.getElementById('btnRiwayatBerikutnya').disabled = result.halaman >= result.total_halaman;
}

document.getElementById('btnRiwayatSebelumnya').addEventListener('click', () => { if (riwayatHalaman > 1) { riwayatHalaman--; loadHistory(); } });
document.getElementById('btnRiwayatBerikutnya').addEventListener('click', () => { riwayatHalaman++; loadHistory(); });

async function loadHistory() {
    try {
        const response = await apiFetch(`${API_URL}/transactions?kategori=${encodeURIComponent(KATEGORI_AKTIF)}&halaman=${riwayatHalaman}&per_halaman=20`);
        const result = await response.json();
        if (riwayatHalaman > result.total_halaman) { riwayatHalaman = result.total_halaman; return loadHistory(); }
        aturKontrolRiwayat(result);
        const tbody = document.getElementById('historyTableBody');
        tbody.innerHTML = ''; 

        if (result.data.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">Belum ada histori transaksi barang.</td></tr>';
            return;
        }

        result.data.forEach(trx => {
            const waktu = new Date(trx.created_at).toLocaleString('id-ID', {
                day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute:'2-digit'
            });
            
            const isMasuk = trx.transaction_type === 'MASUK';
            const badgeJenis = isMasuk ? `<span class="badge bg-success">MASUK</span>` : `<span class="badge bg-danger">KELUAR</span>`;
            const jumlah = escapeHtml(trx.quantity_taken);
            const teksJumlah = isMasuk ? `<span class="text-success fw-bold">+${jumlah}</span>` : `<span class="text-danger fw-bold">-${jumlah}</span>`;

            const tr = document.createElement('tr');
            tr.innerHTML = `
                <td class="ps-4"><small class="text-muted fw-bold">${escapeHtml(waktu)}</small></td>
                <td><span class="badge bg-secondary">${escapeHtml(trx.sku_barcode)}</span></td>
                <td class="fw-bold">${escapeHtml(trx.item_name)}</td>
                <td class="text-center">${badgeJenis}</td>
                <td class="text-center fs-6">${teksJumlah}</td>
                <td><small class="text-muted">${escapeHtml(trx.reference_number || '-')}</small></td>
            `;
            tbody.appendChild(tr);
        });
    } catch (error) {
        document.getElementById('historyTableBody').innerHTML = '<tr><td colspan="6" class="text-center text-danger">Gagal terhubung ke server histori!</td></tr>';
    }
}

// 3. SUBMIT FORM EXCEL / PDF
document.getElementById('uploadForm').addEventListener('submit', async (event) => {
    event.preventDefault(); 
    const fileInput = document.getElementById('excelFile');
    const formData = new FormData();
    formData.append('file', fileInput.files[0]);

    const submitBtn = document.querySelector('#uploadForm button[type="submit"]');
    submitBtn.innerHTML = 'Memproses...';
    submitBtn.disabled = true;

    try {
        const response = await apiFetch(`${API_URL}/items/upload?kategori=${encodeURIComponent(KATEGORI_AKTIF)}`, { method: 'POST', body: formData });
        const result = await response.json();
        
        if (response.ok) {
            alert(`✅ ${result.pesan || 'Sukses Upload File!'}`);
            fileInput.value = ''; 
        } else { alert(`❌ Gagal: ${result.error}`); }
    } catch (error) { alert('Terjadi kesalahan jaringan.'); } 
    finally {
        submitBtn.innerHTML = '<i class="bi bi-cloud-arrow-up me-2"></i>Upload & Proses';
        submitBtn.disabled = false;
    }
});

// 4. SUBMIT FORM MANUAL
document.getElementById('manualForm').addEventListener('submit', async (event) => {
    event.preventDefault(); 
    
    const payload = {
        kategori: KATEGORI_AKTIF,
        vendor: document.getElementById('vendor').value,
        uraian: document.getElementById('uraian').value,
        jumlah: parseInt(document.getElementById('jumlah').value),
        masa_pakai: document.getElementById('masa_pakai').value,
        periode: document.getElementById('periode').value,
        ket: document.getElementById('ket').value
    };

    const btn = document.querySelector('#manualForm button[type="submit"]');
    btn.innerHTML = 'Menyimpan...';
    btn.disabled = true;

    try {
        const response = await apiFetch(`${API_URL}/items`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        
        if (response.ok) { document.getElementById('manualForm').reset(); } 
        else {
            const result = await response.json();
            alert(`❌ Gagal: ${result.error}`);
        }
    } catch (error) { alert('Terjadi kesalahan jaringan.'); } 
    finally {
        btn.innerHTML = '<i class="bi bi-save me-2"></i>Simpan Barang';
        btn.disabled = false;
    }
});

// 5. FUNGSI HAPUS BARANG
async function hapusBarang(sku) {
    const konfirmasi = confirm(`⚠️ Yakin ingin menghapus barang dengan kode: ${sku}?`);
    
    if (konfirmasi) {
        try {
            const response = await apiFetch(`${API_URL}/items/${encodeURIComponent(sku)}?kategori=${encodeURIComponent(KATEGORI_AKTIF)}`, { method: 'DELETE' });
            const result = await response.json();
            if (!response.ok) alert(`❌ Gagal: ${result.error}`);
        } catch (error) { alert('Terjadi kesalahan jaringan atau server mati.'); }
    }
}

// 6. FUNGSI CETAK QR CODE
function cetakQR(sku, namaBarang) {
    // Alamat tautan di dalam QR ditentukan server (BASE_URL pada .env); di sini hanya untuk memuat gambar
    const baseUrl = window.location.origin; 
    // Gambar QR dibuat oleh server sendiri (tidak butuh internet)
    const qrUrl = `${baseUrl}/api/qr?sku=${encodeURIComponent(sku)}&kategori=${encodeURIComponent(KATEGORI_AKTIF)}`;
    const printWindow = window.open('', '_blank', 'width=400,height=500');
    if (!printWindow) { alert('Jendela cetak diblokir peramban. Izinkan pop-up untuk situs ini.'); return; }

    const skuAman = escapeHtml(sku);
    const namaAman = escapeHtml(namaBarang);
    
    printWindow.document.write(`
        <!DOCTYPE html>
        <html>
        <head>
            <title>Cetak QR - ${skuAman}</title>
            <style>
                body { font-family: 'Arial', sans-serif; text-align: center; padding: 20px; margin: 0; }
                .label-box { 
                    border: 2px solid #000; 
                    padding: 15px; 
                    display: inline-block; 
                    border-radius: 8px;
                    width: 250px;
                }
                .logo { width: 80px; margin-bottom: 10px; }
                h3 { margin: 0 0 10px 0; font-size: 16px; text-transform: uppercase; }
                img.qr-image { width: 150px; height: 150px; }
                p.sku-text { margin: 10px 0 0 0; font-size: 14px; font-weight: bold; letter-spacing: 1px; word-break: break-all; }
                @media print { .btn-print { display: none !important; } }
                .btn-print {
                    margin-top: 20px; padding: 10px 20px; background-color: #00A2E9; 
                    color: white; border: none; border-radius: 5px; cursor: pointer; font-weight: bold;
                }
            </style>
        </head>
        <body>
            <div class="label-box">
                <img src="${baseUrl}/Logo_PLN.png" class="logo" alt="PLN">
                <h3>${namaAman}</h3>
                <img src="${qrUrl}" class="qr-image" alt="QR Code" onload="window.print()">
                <p class="sku-text">${skuAman}</p>
            </div>
            <br>
            <button class="btn-print" onclick="window.print()">🖨️ Cetak Sekarang</button>
        </body>
        </html>
    `);
    printWindow.document.close();
}

// 7. KELUAR (LOGOUT)
document.getElementById('btnLogout').addEventListener('click', async () => {
    try { await fetch(`${API_URL}/logout`, { method: 'POST' }); } catch (e) { /* tetap lanjut ke halaman login */ }
    window.location.href = '/login.html';
});

// Inisialisasi awal
loadItems();
loadHistory();

// Update Real-time
const socket = io();
socket.on('stok_berubah', (info) => { 
    if (info && info.kategori && info.kategori !== KATEGORI_AKTIF) return;
    loadItems(); 
    loadHistory(); 
});
socket.on('connect_error', (err) => {
    if (err && err.message === 'unauthorized') {
        window.location.href = '/login.html?next=' + encodeURIComponent(window.location.pathname + window.location.search);
    }
});