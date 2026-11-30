import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { AnchorProvider, BN, Program } from "@coral-xyz/anchor";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram } from "@solana/web3.js";
import idl from "../../target/idl/goal_fund.json";
import "./style.css";

const RPC_URL = "https://api.devnet.solana.com";
const connection = new Connection(RPC_URL, "confirmed");
const utf8 = new TextEncoder();

function getContributionAddress(program, campaign, owner) {
  return PublicKey.findProgramAddressSync(
    [utf8.encode("contribution"), campaign.toBuffer(), owner.toBuffer()],
    program.programId
  )[0];
}

function sol(lamports) {
  return (Number(lamports.toString()) / LAMPORTS_PER_SOL).toLocaleString("ru-RU", {
    maximumFractionDigits: 4
  });
}

function formatDeadline(timestamp) {
  return new Date(Number(timestamp.toString()) * 1000).toLocaleDateString("ru-RU", {
    day: "numeric",
    month: "short",
    year: "numeric"
  });
}

function App() {
  const [wallet, setWallet] = useState(null);
  const [program, setProgram] = useState(null);
  const [campaigns, setCampaigns] = useState([]);
  const [contributions, setContributions] = useState({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: "", goal: "", days: "7" });
  const [amounts, setAmounts] = useState({});

  const connected = Boolean(wallet?.publicKey && program);

  const loadCampaigns = useCallback(async (activeProgram, owner) => {
    if (!activeProgram) return;
    const entries = await activeProgram.account.campaign.all();
    const sorted = entries.sort(
      (a, b) => Number(b.account.campaignId.toString()) - Number(a.account.campaignId.toString())
    );
    setCampaigns(sorted);

    if (owner) {
      const entriesWithContributions = await Promise.all(
        sorted.map(async ({ publicKey }) => {
          const address = getContributionAddress(activeProgram, publicKey, owner);
          const account = await activeProgram.account.contribution.fetchNullable(address);
          return [publicKey.toBase58(), account];
        })
      );
      setContributions(Object.fromEntries(entriesWithContributions));
    }
  }, []);

  useEffect(() => {
    if (program) {
      loadCampaigns(program, wallet?.publicKey).catch((error) =>
        setMessage(`Не удалось загрузить кампании: ${error.message}`)
      );
    }
  }, [program, wallet, loadCampaigns]);

  async function connectWallet() {
    const provider = window.solana;
    if (!provider?.isPhantom) {
      setMessage("Установите Phantom Wallet и переключитесь на Devnet.");
      return;
    }
    try {
      const response = await provider.connect();
      const anchorProvider = new AnchorProvider(connection, provider, {
        commitment: "confirmed",
        preflightCommitment: "confirmed"
      });
      setWallet({ publicKey: response.publicKey });
      setProgram(new Program(idl, anchorProvider));
      setMessage("");
    } catch (error) {
      setMessage(`Не удалось подключить кошелёк: ${error.message}`);
    }
  }

  async function runAction(action, successMessage) {
    if (!connected || busy) return;
    setBusy(true);
    setMessage("");
    try {
      await action();
      await loadCampaigns(program, wallet.publicKey);
      setMessage(successMessage);
    } catch (error) {
      setMessage(error.message || "Транзакция не выполнена.");
    } finally {
      setBusy(false);
    }
  }

  async function simulateAndSend(instruction) {
    await instruction.simulate();
    setMessage("Симуляция пройдена. Подтвердите транзакцию в Phantom.");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return instruction.rpc();
  }

  async function createCampaign(event) {
    event.preventDefault();
    if (!form.name.trim() || new TextEncoder().encode(form.name.trim()).length > 48) {
      setMessage("Название должно содержать от 1 до 48 UTF-8 байт.");
      return;
    }
    const goal = Math.round(Number(form.goal) * LAMPORTS_PER_SOL);
    const days = Number(form.days);
    if (!Number.isSafeInteger(goal) || goal <= 0 || !Number.isInteger(days) || days < 1 || days > 90) {
      setMessage("Укажите положительную цель и срок от 1 до 90 дней.");
      return;
    }

    await runAction(async () => {
      const campaignId = Date.now();
      const campaignIdBytes = Uint8Array.from(new BN(campaignId).toArray("le", 8));
      const campaign = PublicKey.findProgramAddressSync(
        [utf8.encode("campaign"), wallet.publicKey.toBuffer(), campaignIdBytes],
        program.programId
      )[0];
      const instruction = program.methods
        .createCampaign(
          new BN(campaignId),
          new BN(goal),
          new BN(Math.floor(Date.now() / 1000) + days * 24 * 60 * 60),
          form.name.trim()
        )
        .accounts({
          creator: wallet.publicKey,
          campaign,
          systemProgram: SystemProgram.programId
        });
      await simulateAndSend(instruction);
      setForm({ name: "", goal: "", days: "7" });
    }, "Кампания создана.");
  }

  async function contribute(campaignAddress) {
    const amount = Math.round(Number(amounts[campaignAddress.toBase58()]) * LAMPORTS_PER_SOL);
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      setMessage("Введите сумму вклада больше нуля.");
      return;
    }
    await runAction(async () => {
      const contribution = getContributionAddress(program, campaignAddress, wallet.publicKey);
      const instruction = program.methods
        .contribute(new BN(amount))
        .accounts({
          campaign: campaignAddress,
          contribution,
          contributor: wallet.publicKey,
          systemProgram: SystemProgram.programId
        });
      await simulateAndSend(instruction);
      setAmounts((current) => ({ ...current, [campaignAddress.toBase58()]: "" }));
    }, "Вклад отправлен.");
  }

  async function claim(campaignAddress) {
    await runAction(async () => {
      const instruction = program.methods
        .claim()
        .accounts({ campaign: campaignAddress, creator: wallet.publicKey });
      await simulateAndSend(instruction);
    }, "Средства переведены автору кампании.");
  }

  async function refund(campaignAddress) {
    await runAction(async () => {
      const contribution = getContributionAddress(program, campaignAddress, wallet.publicKey);
      const instruction = program.methods
        .refund()
        .accounts({
          campaign: campaignAddress,
          contribution,
          contributor: wallet.publicKey
        });
      await simulateAndSend(instruction);
    }, "Вклад возвращён на кошелёк.");
  }

  const now = useMemo(() => Math.floor(Date.now() / 1000), [campaigns, message]);

  return (
    <main className="page-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="GoalFund — главная">
          <span className="brand-mark">g.</span>
          <span>goalfund</span>
        </a>
        <div className="network"><span /> Solana · Devnet</div>
        <button className="wallet-button" onClick={connectWallet}>
          {connected ? `${wallet.publicKey.toBase58().slice(0, 4)}…${wallet.publicKey.toBase58().slice(-4)}` : "Подключить кошелёк"}
        </button>
      </header>

      <section className="hero">
        <div className="hero-copy">
          <p className="eyebrow">ИДЕИ, КОТОРЫЕ СТАНОВЯТСЯ ДЕЛОМ</p>
          <h1>Собирай на то,<br /><em>что важно.</em></h1>
          <p className="hero-text">
            Создай кампанию, укажи честную цель и собери поддержку. Если цель не достигнута до срока,
            каждый участник сможет вернуть свой вклад.
          </p>
          <a className="text-link" href="#campaigns">Смотреть сборы <span aria-hidden="true">↓</span></a>
        </div>
        <div className="hero-card">
          <div className="orbit orbit-one" /><div className="orbit orbit-two" />
          <div className="hero-card-top"><span>ПРОСТО И ПРОЗРАЧНО</span><span className="sun">✳</span></div>
          <div className="hero-card-bottom">
            <div className="hero-number">01<span> / 03</span></div>
            <p>Условия записаны<br />в смарт-контракте</p>
          </div>
        </div>
      </section>

      <section className="create-section" id="create">
        <div className="section-heading">
          <div><p className="eyebrow">ТВОЙ ПРОЕКТ</p><h2>Запустить сбор</h2></div>
          <p className="section-note">Без посредников. Успех или возврат —<br />правила задаёт программа.</p>
        </div>
        <form className="create-form" onSubmit={createCampaign}>
          <label className="field field-name">
            <span>Название кампании</span>
            <input maxLength="48" value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} placeholder="Например, мастерская во дворе" />
          </label>
          <label className="field">
            <span>Цель, SOL</span>
            <input type="number" min="0.000000001" step="any" value={form.goal} onChange={(event) => setForm({ ...form, goal: event.target.value })} placeholder="2.5" />
          </label>
          <label className="field field-days">
            <span>Срок, дней</span>
            <input type="number" min="1" max="90" value={form.days} onChange={(event) => setForm({ ...form, days: event.target.value })} />
          </label>
          <button className="primary-button" disabled={!connected || busy} type="submit">
            Создать кампанию <span aria-hidden="true">↗</span>
          </button>
        </form>
        {!connected && <p className="form-hint">Для создания сбора подключи Phantom на Devnet.</p>}
      </section>

      <section className="campaign-section" id="campaigns">
        <div className="section-heading campaign-heading">
          <div><p className="eyebrow">СООБЩЕСТВО</p><h2>Открытые сборы <span className="count">{campaigns.length}</span></h2></div>
          {connected && <button className="refresh-button" onClick={() => loadCampaigns(program, wallet.publicKey)}>Обновить ↻</button>}
        </div>
        {!connected ? (
          <div className="empty-state"><span className="empty-icon">◎</span><p>Подключи кошелёк, чтобы увидеть кампании в сети.</p></div>
        ) : campaigns.length === 0 ? (
          <div className="empty-state"><span className="empty-icon">✳</span><p>Пока нет кампаний. Создай первую — пусть хорошая идея найдёт поддержку.</p></div>
        ) : (
          <div className="campaign-grid">
            {campaigns.map(({ account, publicKey }) => {
              const address = publicKey.toBase58();
              const amount = Number(account.raisedLamports.toString());
              const goal = Number(account.goalLamports.toString());
              const percentage = Math.min(100, Math.round((amount / goal) * 100));
              const ended = now >= Number(account.deadline.toString());
              const successful = amount >= goal;
              const isCreator = account.creator.equals(wallet.publicKey);
              const contribution = contributions[address];
              const refundAvailable = ended && !successful && contribution?.amount?.gt(new BN(0)) && !contribution.refunded;

              return (
                <article className="campaign-card" key={address}>
                  <div className="card-meta">
                    <span className={`status ${account.claimed ? "status-done" : ended ? "status-ended" : "status-open"}`}>
                      {account.claimed ? "Выплачено" : ended ? (successful ? "Цель достигнута" : "Сбор завершён") : "Сбор открыт"}
                    </span>
                    <span className="campaign-id">#{account.campaignId.toString().slice(-5)}</span>
                  </div>
                  <h3>{account.name}</h3>
                  <div className="progress-track"><span style={{ width: `${percentage}%` }} /></div>
                  <div className="amount-row">
                    <strong>{sol(account.raisedLamports)} <small>SOL</small></strong>
                    <span>из {sol(account.goalLamports)} SOL</span>
                  </div>
                  <div className="card-footer">
                    <span>до {formatDeadline(account.deadline)}</span>
                    <span>{percentage}%</span>
                  </div>
                  {!ended && !successful && !account.claimed && (
                    <div className="card-action">
                      <input
                        aria-label={`Сумма вклада для ${account.name}`}
                        type="number"
                        min="0.000000001"
                        step="any"
                        placeholder="SOL"
                        value={amounts[address] || ""}
                        onChange={(event) => setAmounts({ ...amounts, [address]: event.target.value })}
                      />
                      <button disabled={busy} onClick={() => contribute(publicKey)}>Поддержать ↗</button>
                    </div>
                  )}
                  {isCreator && successful && !account.claimed && (
                    <button className="card-wide-action" disabled={busy} onClick={() => claim(publicKey)}>Получить средства ↗</button>
                  )}
                  {refundAvailable && (
                    <button className="card-wide-action secondary-action" disabled={busy} onClick={() => refund(publicKey)}>Вернуть мой вклад</button>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      {message && <div className="notice" role="status">{message}</div>}
      <footer className="footer">
        <span>goalfund <span className="footer-dot">●</span> учебный MVP</span>
        <span>Тестовая сеть Solana Devnet</span>
      </footer>
    </main>
  );
}

createRoot(document.getElementById("root")).render(<App />);
