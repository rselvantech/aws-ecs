const express = require('express');
const app = express();
const PORT = process.env.PORT || 3000;
const VERSION = process.env.APP_VERSION || '1.0.0';

app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        version: VERSION,
        timestamp: new Date().toISOString()
    });
});

app.get('/api/ledger', (req, res) => {
    res.json({
        account: 'ACC-001',
        currency: 'CAD',
        balance: 12450.75,
        transactions: [
            { id: 'TXN-001', amount: 500.00, type: 'credit', date: '2026-05-01' },
            { id: 'TXN-002', amount: -120.50, type: 'debit', date: '2026-05-01' },
        ]
    });
});

app.listen(PORT, () => {
    console.log(`ledger-api v${VERSION} listening on :${PORT}`);
});