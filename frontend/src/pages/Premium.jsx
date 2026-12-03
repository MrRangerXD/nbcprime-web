import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Check, Sparkles, Loader2, Copy, CheckCheck, RefreshCw, Crown, PartyPopper } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Badge } from '../components/ui';

const PERKS = [
  'Unlimited nukes & mass actions',
  'No command cooldowns',
  'Priority action queue',
  'Premium badge on your profile',
];

const COINS = [
  { id: 'LTC', label: 'Litecoin' },
  { id: 'SOL', label: 'Solana' },
];

const qr = (data) =>
  `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=8&ecc=M&data=${encodeURIComponent(data)}`;

const fmtAmount = (n) => {
  const s = Number(n).toFixed(8);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
};

function PaymentHistory({ reloadKey }) {
  const [rows, setRows] = useState([]);

  useEffect(() => {
    api.get('/api/premium/history').then((d) => setRows(d.data || [])).catch(() => {});
  }, [reloadKey]);

  if (!rows.length) return null;

  return (
    <div className="card overflow-hidden p-0">
      <div className="border-b border-edge px-5 py-4 font-display font-semibold">Payment history</div>
      {rows.map((r) => (
        <div key={r.id} className="flex items-center justify-between border-b border-edge/60 px-5 py-3 text-sm last:border-0">
          <div>
            <span className="font-medium">{r.plan}</span>
            <span className="ml-2 text-muted">{fmtAmount(r.amountCrypto)} {r.currency}</span>
          </div>
          <Badge tone={r.status === 'approved' ? 'green' : r.status === 'pending' ? 'amber' : 'default'}>
            {r.status}
          </Badge>
        </div>
      ))}
    </div>
  );
}

export default function Premium() {
  const { user, refresh } = useAuth();
  const navigate = useNavigate();

  const [plans, setPlans] = useState([]);
  const [status, setStatus] = useState(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [coin, setCoin] = useState('LTC');
  const [intent, setIntent] = useState(null);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [copied, setCopied] = useState(null);
  const [msg, setMsg] = useState(null);
  const [left, setLeft] = useState(0);
  const [done, setDone] = useState(false);
  const [historyKey, setHistoryKey] = useState(0);

  const intentRef = useRef(null);
  useEffect(() => { intentRef.current = intent; }, [intent]);

  const loadStatus = useCallback(async () => {
    if (!user) { setStatusLoading(false); return; }
    try {
      const s = await api.get('/api/premium/status');
      setStatus(s);
      if (s.pending && !intentRef.current) {
        setIntent(s.pending);
        setLeft(Math.max(0, Math.floor((new Date(s.pending.expiresAt) - Date.now()) / 1000)));
      }
    } catch { /* offline */ }
    finally { setStatusLoading(false); }
  }, [user]);

  useEffect(() => {
    api.get('/api/premium/plans').then((r) => r?.plans?.length && setPlans(r.plans)).catch(() => {});
    loadStatus();
  }, [loadStatus]);

  const finish = useCallback((text) => {
    setMsg({ ok: true, text });
    setIntent(null);
    setDone(true);
    setHistoryKey((k) => k + 1);
    loadStatus();
    refresh?.();
  }, [loadStatus, refresh]);

  const check = useCallback(async (silent) => {
    const current = intentRef.current;
    if (!current) return;
    if (!silent) setChecking(true);

    try {
      const r = await api.post(`/api/premium/verify/${current.id}`);

      if (r.status === 'approved') {
        finish(r.message || 'Payment confirmed. Premium activated.');
      } else if (r.status === 'expired') {
        setMsg({ ok: false, text: r.message || 'Payment window expired. Start again.' });
        setIntent(null);
      } else if (r.status === 'rejected') {
        setMsg({ ok: false, text: r.message || 'Transaction already used.' });
        setHistoryKey((k) => k + 1);
      } else if (!silent) {
        setMsg({ ok: false, text: r.message || 'Payment nahi mila. Do Payment, phir Verify dabao.' });
      }
    } catch (e) {
      if (!silent) setMsg({ ok: false, text: String(e.message).replace(/_/g, ' ') });
    } finally {
      setChecking(false);
    }
  }, [finish]);

  // auto-poll
  useEffect(() => {
    if (!intent || done) return;
    const id = setInterval(() => check(true), 12000);
    return () => clearInterval(id);
  }, [intent, done, check]);

  // countdown + auto expire
  useEffect(() => {
    if (!intent) return;
    const tick = () => {
      const ms = new Date(intent.expiresAt) - Date.now();
      setLeft(Math.max(0, Math.floor(ms / 1000)));
      if (ms <= 0) {
        setIntent(null);
        setMsg({ ok: false, text: 'Payment window expire ho gaya. Naya QR banao.' });
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [intent]);

  const start = async (planId) => {
    if (!user) return navigate('/login');
    if (busy) return;
    setBusy(true);
    setMsg(null);
    setDone(false);

    try {
      const r = await api.post('/api/premium/intent', { plan: planId, currency: coin });

      if (r.settled?.length) {
        setMsg({ ok: true, text: 'Tumhara pichla payment confirm ho gaya — premium active hai.' });
        setHistoryKey((k) => k + 1);
        refresh?.();
        loadStatus();
      }

      setIntent(r.intent);
      setLeft(Math.max(0, Math.floor((new Date(r.intent.expiresAt) - Date.now()) / 1000)));
    } catch (e) {
      setMsg({ ok: false, text: String(e.message).replace(/_/g, ' ') });
    } finally {
      setBusy(false);
    }
  };

  // coin badla -> purana pending server pe cancel
  const switchCoin = async (nextCoin) => {
    if (nextCoin === coin) return;
    setCoin(nextCoin);
    setMsg(null);
    const id = intent?.id;
    setIntent(null);
    if (id) await api.post(`/api/premium/cancel/${id}`).catch(() => {});
  };

  const changePlan = async () => {
    const id = intent?.id;
    setIntent(null);
    setMsg(null);
    if (id) await api.post(`/api/premium/cancel/${id}`).catch(() => {});
  };

  const copy = async (val, key) => {
    try { await navigator.clipboard.writeText(val); } catch { /* blocked */ }
    setCopied(key);
    setTimeout(() => setCopied(null), 1500);
  };

  const mm = String(Math.floor(left / 60)).padStart(2, '0');
  const ss = String(left % 60).padStart(2, '0');

  const statCards = statusLoading
    ? [
        { label: 'Status', value: '…', icon: Crown },
        { label: 'VIP Commands', value: '…', icon: Crown },
        { label: 'Support', value: '…', icon: null },
      ]
    : [
        { label: 'Status', value: status?.label ?? (status?.premium ? 'Premium' : 'Free'), icon: Crown },
        { label: 'VIP Commands', value: status?.vip ?? (status?.premium ? 'Unlocked' : 'Locked'), icon: Crown },
        { label: 'Support', value: status?.support ?? 'Standard', icon: null },
      ];

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-3xl font-bold">Get Premium</h1>
          <p className="mt-1.5 text-sm text-muted">Unlimited nukes, no cooldowns, priority queue.</p>
        </div>
        {statusLoading ? (
          <Badge>…</Badge>
        ) : status?.premium ? (
          <Badge tone="green">
            <Crown size={12} className="mr-1.5" />
            {status.until ? `Until ${new Date(status.until).toLocaleDateString()}` : 'Lifetime'}
          </Badge>
        ) : (
          <Badge>Not subscribed</Badge>
        )}
      </div>

      <div className="grid gap-4 sm:grid-cols-3">
        {statCards.map((c) => (
          <div key={c.label} className="card p-5">
            <div className="flex items-center justify-between">
              <span className="text-[11px] uppercase tracking-wider text-muted">{c.label}</span>
              {c.icon && <Crown className="h-3.5 w-3.5 text-muted" />}
            </div>
            <div className="mt-3 font-display text-2xl font-bold">{c.value}</div>
          </div>
        ))}
      </div>

      {msg && (
        <div className={'rounded-xl border px-4 py-3 text-sm ' + (msg.ok
          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
          : 'border-red-500/30 bg-red-500/10 text-red-300')}>
          {msg.text}
        </div>
      )}

      {done && (
        <div className="card flex items-center gap-3 border-emerald-500/30 bg-emerald-500/[0.06] p-5">
          <PartyPopper className="h-5 w-5 text-emerald-400" />
          <div className="text-sm">
            <div className="font-semibold text-emerald-300">Premium active</div>
            <div className="text-xs text-muted">Bot me abhi premium commands chal jayengi.</div>
          </div>
          <button onClick={() => { setDone(false); setMsg(null); }} className="btn-ghost ml-auto">
            Renew
          </button>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        {COINS.map((c) => (
          <button
            key={c.id}
            onClick={() => switchCoin(c.id)}
            className={'rounded-xl border px-4 py-2 text-sm transition ' + (coin === c.id
              ? 'border-accent/50 bg-accent/10 text-white'
              : 'border-edge text-muted hover:bg-white/5 hover:text-white')}
          >
            Pay with {c.label}
          </button>
        ))}
      </div>

      {!intent ? (
        <div className="grid gap-4 sm:grid-cols-3">
          {plans.map((p) => {
            const popular = p.id === '30d';
            return (
              <div key={p.id} className={'card relative p-5 ' + (popular ? 'border-accent/50 bg-accent/[0.06]' : '')}>
                {popular && (
                  <span className="absolute -top-2.5 left-5 rounded-full bg-accent px-2.5 py-0.5 text-[10px] font-semibold text-white">
                    Most popular
                  </span>
                )}
                <div className="text-[11px] uppercase tracking-wider text-muted">{p.label}</div>
                <div className="mt-1 text-xs text-muted">
                  {p.days ? `${p.days} days access` : 'One time — never expires'}
                </div>
                <div className="mt-3 flex items-baseline gap-2">
                  <span className="font-display text-3xl font-bold">₹{p.inr}</span>
                  <span className="text-sm text-muted">/ ${Number(p.usd || 0).toFixed(2)}</span>
                </div>
                <ul className="mt-4 space-y-2">
                  {PERKS.map((perk) => (
                    <li key={perk} className="flex items-start gap-2 text-[13px] text-muted">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />{perk}
                    </li>
                  ))}
                </ul>
                <button onClick={() => start(p.id)} disabled={busy} className={'mt-5 w-full ' + (popular ? 'btn-primary' : 'btn-ghost')}>
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  Choose {p.label.toLowerCase()}
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="card grid gap-5 p-5 sm:grid-cols-[220px_1fr]">
          <div className="self-start rounded-xl bg-white p-2">
            <img
              src={qr(intent.uri)}
              alt="payment qr"
              className="mx-auto block h-full w-full"
              onError={(e) => { e.currentTarget.style.display = 'none'; }}
            />
          </div>
          <div>
            <div className="flex items-center justify-between">
              <div className="text-sm font-medium">{intent.label} — {intent.currency}</div>
              <div className="text-xs text-muted">{mm}:{ss} left</div>
            </div>

            <div className="mt-3 text-[11px] uppercase tracking-wider text-muted">Send exactly</div>
            <div className="mt-1 flex items-center gap-2">
              <span className="font-mono text-lg">{fmtAmount(intent.amount)} {intent.currency}</span>
              <button onClick={() => copy(String(intent.amount), 'amt')} className="text-muted hover:text-white">
                {copied === 'amt' ? <CheckCheck className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </div>

            <div className="mt-3 text-[11px] uppercase tracking-wider text-muted">To address</div>
            <div className="mt-1 flex items-center gap-2">
              <span className="break-all font-mono text-xs text-white/80">{intent.address}</span>
              <button onClick={() => copy(intent.address, 'addr')} className="shrink-0 text-muted hover:text-white">
                {copied === 'addr' ? <CheckCheck className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </div>

            <div className="mt-4 flex flex-wrap gap-2">
              <button onClick={() => check(false)} disabled={checking} className="btn-primary">
                {checking ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                Verify payment
              </button>
              <button onClick={changePlan} className="btn-ghost">Change plan</button>
            </div>

            <p className="mt-3 text-xs text-muted">
              Payment bhejne ke baad Verify dabao — exact amount match hone par hi approve hoga. Auto-check 12s.
            </p>
          </div>
        </div>
      )}

      <PaymentHistory reloadKey={historyKey} />

      <div className="card p-5 text-sm text-muted">
        <div className="font-display font-semibold text-white">How it works</div>
        <p className="mt-1">
          Plan chuno, QR scan karo ya address copy karo, exact amount bhejo, phir Verify dabao. Transaction
          chain pe milte hi premium turant activate — koi admin approval nahi.
        </p>
      </div>
    </div>
  );
}
