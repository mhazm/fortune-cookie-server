import { getCacheJson, setCacheJson } from "../config/redis.js";
import { buildDeliveryOrder } from "../utils/generateDeliveryOrder.js";
import { buildJobInvoice } from "../utils/generateManifest.js";

const DISCORD_API_BASE = "https://discord.com/api/v10";
const NISMARA_GUILD_ID = process.env.NISMARA_GUILD_ID || "863959415702028318";
const WEB_URL = (process.env.WEB_URL || "https://transport.nismara.web.id").replace(/\/+$/, "");

const COLOR_GREEN = 0x2ecc71;
const COLOR_EMERALD = 0x10b981;
const COLOR_RED = 0xe74c3c;
const COLOR_BLUE = 0x3498db;
const COLOR_YELLOW = 0xf1c40f;
const COLOR_ORANGE = 0xf39c12;
const COLOR_SP1 = 0xffa500;
const COLOR_SP2 = 0xff0000;

const WARNING_THRESHOLD = 50;
const WARNING_PENALTY_ADD = 20;

const dmChannelCache = new Map();
let warnedMissingToken = false;

function getBotToken() {
  return String(process.env.DISCORD_BOT_SECRET || process.env.DISCORD_BOT_TOKEN || "").trim();
}

function safeFieldValue(val, max = 1024) {
  if (val === undefined || val === null || val === "") return "-";
  const str = String(val).trim();
  if (!str) return "-";
  return str.length <= max ? str : `${str.slice(0, max - 3)}...`;
}

function formatNumId(n) {
  return Math.round(Number(n || 0)).toLocaleString("id-ID");
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds || 0)));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}j ${m}m ${s}d`;
  if (m > 0) return `${m}m ${s}d`;
  return `${s}d`;
}

async function getGuildSettings(db) {
  if (!db) return null;
  const cacheKey = `cache:guildsettings:${NISMARA_GUILD_ID}`;
  const cached = await getCacheJson(cacheKey);
  if (cached) return cached;

  const doc = await db.collection("guildsettings").findOne({ guildId: NISMARA_GUILD_ID });
  if (doc) {
    setCacheJson(cacheKey, doc, 300).catch(() => {});
  }
  return doc || null;
}

async function openDmChannel(discordId, token) {
  const id = String(discordId || "").trim();
  if (!id) return null;
  if (dmChannelCache.has(id)) {
    return dmChannelCache.get(id);
  }

  const res = await fetch(`${DISCORD_API_BASE}/users/@me/channels`, {
    method: "POST",
    headers: {
      Authorization: `Bot ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ recipient_id: id }),
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.warn(`[Discord DM] Failed to open DM channel for ${id}: HTTP ${res.status} ${errText.slice(0, 120)}`);
    return null;
  }

  const data = await res.json();
  if (data?.id) {
    dmChannelCache.set(id, data.id);
    return data.id;
  }
  return null;
}

export async function sendChannelMessage(channelId, { content, embeds = [], attachment = null } = {}) {
  if (process.env.DISABLE_DISCORD_NOTIFY === "1") return false;

  const token = getBotToken();
  if (!token) {
    if (!warnedMissingToken) {
      warnedMissingToken = true;
      console.warn("[Discord Notifier] DISCORD_BOT_SECRET is not set; skipping Discord notifications.");
    }
    return false;
  }
  if (!channelId) return false;

  const url = `${DISCORD_API_BASE}/channels/${channelId}/messages`;
  let res;

  if (attachment?.buffer && attachment?.filename) {
    const form = new FormData();
    const payload = {
      ...(content ? { content } : {}),
      ...(embeds.length > 0 ? { embeds } : {}),
      attachments: [
        {
          id: 0,
          filename: attachment.filename,
        },
      ],
    };
    form.append("payload_json", JSON.stringify(payload));
    form.append(
      "files[0]",
      new Blob([attachment.buffer], { type: attachment.contentType || "application/pdf" }),
      attachment.filename
    );

    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
      },
      body: form,
      signal: AbortSignal.timeout(15000),
    });
  } else {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bot ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ...(content ? { content } : {}),
        ...(embeds.length > 0 ? { embeds } : {}),
      }),
      signal: AbortSignal.timeout(10000),
    });
  }

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    console.warn(`[Discord Notifier] Failed sending to channel ${channelId}: HTTP ${res.status} ${errText.slice(0, 160)}`);
    return false;
  }

  return true;
}

/**
 * Checks whether a Discord user is actively boosting the Nismara guild via Discord REST API,
 * cached in Redis for 5 minutes. Falls back to `fallbackIsBooster` (from MongoDB `users.isBooster`)
 * if no bot token is configured or Discord API is temporarily unavailable.
 */
export async function checkIsDiscordBooster(discordId, fallbackIsBooster = false) {
  const id = String(discordId || "").trim();
  if (!id) return Boolean(fallbackIsBooster);

  const cacheKey = `cache:discord_booster:${id}`;
  const cached = await getCacheJson(cacheKey);
  if (cached && typeof cached.isBooster === "boolean") {
    return cached.isBooster;
  }

  const token = getBotToken();
  if (!token) {
    return Boolean(fallbackIsBooster);
  }

  try {
    const res = await fetch(`${DISCORD_API_BASE}/guilds/${NISMARA_GUILD_ID}/members/${id}`, {
      headers: { Authorization: `Bot ${token}` },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const member = await res.json();
      const isBooster = Boolean(member?.premium_since);
      setCacheJson(cacheKey, { isBooster }, 300).catch(() => {});
      return isBooster;
    }
  } catch {
    // Non-fatal fallback to DB flag
  }

  return Boolean(fallbackIsBooster);
}

/**
 * Sends a dedicated Fuel Consumption DM report (Garage deduction + remaining tank + Market purchase).
 */
export async function notifyFuelConsumption(
  discordId,
  {
    sourceCity = "Unknown",
    destinationCity = "Unknown",
    fuelUsedL = 0,
    fuelFromGarage = 0,
    remainingGarageFuel = 0,
    fuelBoughtFromMarket = 0,
    marketFuelPricePerL = 0,
    fuelCost = 0,
  } = {}
) {
  if (process.env.DISABLE_DISCORD_NOTIFY === "1") return false;
  const id = String(discordId || "").trim();
  const totalFuel = Math.round(Number(fuelUsedL || 0));
  if (!id || totalFuel <= 0) return false;

  const fields = [
    {
      name: "Total Konsumsi",
      value: `${totalFuel} L`,
      inline: true,
    },
  ];

  const usedGarage = Math.round(Number(fuelFromGarage || 0));
  const boughtMarket = Math.round(Number(fuelBoughtFromMarket || 0));

  if (usedGarage > 0) {
    fields.push({
      name: "✅ Diambil dari Garasi",
      value: `${usedGarage} L\n*(Sisa stok tangki Anda: **${Math.max(0, Math.round(remainingGarageFuel))} L**)*`,
      inline: false,
    });
  }

  if (boughtMarket > 0) {
    let marketDesc =
      `Membeli sisa bahan bakar: **${boughtMarket} L**\n` +
      `Harga Market: **${Number(marketFuelPricePerL || 0).toFixed(2)} N¢/L**\n` +
      `Total Biaya: **${formatNumId(fuelCost)} N¢**`;
    if (usedGarage > 0) {
      marketDesc = `⚠️ *Stok garasi tidak mencukupi!*\n` + marketDesc;
    }
    fields.push({
      name: "💵 Pembelian dari Market",
      value: marketDesc,
      inline: false,
    });
  }

  const fuelEmbed = {
    title: "⛽ Laporan Konsumsi Bahan Bakar",
    description: `Job: **${safeFieldValue(sourceCity)} ➔ ${safeFieldValue(destinationCity)}**`,
    color: COLOR_YELLOW,
    fields,
    timestamp: new Date().toISOString(),
  };

  return sendUserDM(id, { embeds: [fuelEmbed] }).catch(() => false);
}

export async function sendUserDM(discordId, payload) {
  if (process.env.DISABLE_DISCORD_NOTIFY === "1") return false;

  const token = getBotToken();
  if (!token) {
    if (!warnedMissingToken) {
      warnedMissingToken = true;
      console.warn("[Discord Notifier] DISCORD_BOT_SECRET is not set; skipping Discord notifications.");
    }
    return false;
  }

  const dmChannelId = await openDmChannel(discordId, token);
  if (!dmChannelId) return false;

  const ok = await sendChannelMessage(dmChannelId, payload);
  if (!ok) {
    dmChannelCache.delete(String(discordId));
  }
  return ok;
}

/**
 * Silvia parity: notify driver DM & manager log channel when a job is canceled (+penalty).
 */
export async function notifyJobCanceled(db, { discordId, jobId, points = 5, reason }) {
  if (process.env.DISABLE_DISCORD_NOTIFY === "1") return;
  if (!discordId || !jobId) return;

  const nowIso = new Date().toISOString();
  const safeReason = reason || "Pekerjaan dibatalkan sebelum selesai.";

  // 1. Driver DM
  const driverEmbed = {
    title: "⚠️ Job Canceled",
    description: `Kamu mendapatkan **${points} poin penalti**`,
    color: COLOR_RED,
    fields: [
      { name: "Job ID", value: `#${jobId}`, inline: true },
      { name: "Alasan", value: safeFieldValue(safeReason), inline: false },
    ],
    footer: { text: "Nismara Companion Tracker" },
    timestamp: nowIso,
  };
  await sendUserDM(discordId, { embeds: [driverEmbed] }).catch(() => {});

  // 2. Manager Log Channel
  const settings = await getGuildSettings(db);
  if (settings?.channelLog) {
    const logEmbed = {
      title: "📊 Job Penalty Issued",
      color: COLOR_ORANGE,
      fields: [
        { name: "Driver", value: `<@${discordId}>`, inline: true },
        { name: "Job ID", value: `#${jobId}`, inline: true },
        { name: "Penalty", value: String(points), inline: true },
        { name: "Reason", value: safeFieldValue(safeReason), inline: false },
      ],
      footer: { text: "Nismara Companion Tracker" },
      timestamp: nowIso,
    };
    await sendChannelMessage(settings.channelLog, { embeds: [logEmbed] }).catch(() => {});
  }
}

/**
 * Silvia parity: notify driver DM (with Delivery Order or Passenger Manifest PDF),
 * Special Contract channel, and auto-cancel penalty alert if previous job was abandoned.
 */
export async function notifyJobStarted(
  db,
  {
    user,
    jobId,
    game,
    gameMode,
    jobCategory,
    marketType,
    isSpecialContract,
    sourceCity,
    destinationCity,
    sourceCompany,
    destinationCompany,
    cargoName,
    cargoMass,
    plannedDistanceKm,
    stops = [],
    totalPassengers = 0,
    vehicleBrand,
    vehicleModel,
    fleetNumber,
    startedAt,
    isHardcoreEligibleAtStart,
    hardcoreDisqualifyReason,
    autoCanceledJob = null,
  }
) {
  if (process.env.DISABLE_DISCORD_NOTIFY === "1") return;
  const discordId = String(user?.discordId || "");
  if (!discordId) return;

  const isCoach = jobCategory === "coach";
  const isCar = jobCategory === "car";
  const vehicleEmoji = isCoach ? "🚌" : isCar ? "🚗" : "🚛";
  const driverName = user?.name || "Driver";
  const startedDate = startedAt ? new Date(startedAt) : new Date();
  const startedUnix = Math.floor(startedDate.getTime() / 1000);
  const nowIso = startedDate.toISOString();
  const settings = await getGuildSettings(db);

  // 1. If starting this job auto-canceled a previous ONGOING job -> send Silvia cancel penalty DM + log
  if (autoCanceledJob?.jobId) {
    await notifyJobCanceled(db, {
      discordId,
      jobId: autoCanceledJob.jobId,
      points: autoCanceledJob.penaltyPoints || 5,
      reason: `Pinalti Pembatalan Pekerjaan: Memulai Pekerjaan baru (#${jobId}) sebelum menyelesaikan pekerjaan sebelumnya (#${autoCanceledJob.jobId})`,
    });
  }

  // 2. Special Contract Started embed to contractChannel
  if (isSpecialContract && settings?.contractChannel) {
    const specialEmbed = {
      title: `${vehicleEmoji} Special Contract Started! - Job #${jobId}`,
      url: `${WEB_URL}/jobs/${jobId}`,
      color: isCoach ? COLOR_EMERALD : COLOR_YELLOW,
      author: {
        name: driverName,
        ...(user?.image ? { icon_url: user.image } : {}),
      },
      ...(user?.image ? { thumbnail: { url: user.image } } : {}),
      fields: [
        { name: `${vehicleEmoji} Driver`, value: `<@${discordId}>`, inline: true },
        ...(isCoach
          ? [
              { name: "🎫 Layanan Bus", value: safeFieldValue(marketType || "Coach Job"), inline: true },
            ]
          : [
              { name: "🏢 Perusahaan Awal", value: safeFieldValue(sourceCompany), inline: true },
              { name: "🏭 Perusahaan Tujuan", value: safeFieldValue(destinationCompany), inline: true },
            ]),
        {
          name: "🗺️ Rute",
          value: safeFieldValue(`${sourceCity} → ${destinationCity} (${plannedDistanceKm || 0} Km)`),
          inline: false,
        },
        {
          name: isCoach ? "👥 Penumpang & Stops" : "🧾 Kargo",
          value: isCoach
            ? `${totalPassengers || 0} penumpang (${stops.length} pemberhentian)`
            : `${cargoName || "Freight"} (${cargoMass || 0} t)`,
          inline: true,
        },
        { name: "📆 Dimulai Pada", value: `<t:${startedUnix}:F>`, inline: true },
        { name: "🌐 World", value: safeFieldValue(game), inline: true },
      ],
      footer: {
        text: `${vehicleBrand || "Vehicle"} - ${vehicleModel || ""}${fleetNumber ? ` (${fleetNumber})` : ""} • Nismara Companion`,
      },
      timestamp: nowIso,
    };

    await sendChannelMessage(settings.contractChannel, { embeds: [specialEmbed] }).catch(() => {});
  }

  // 3. Generate Delivery Order (Truck) OR Passenger Manifest (Coaches) PDF
  let attachment = null;
  let docLabel = isCoach ? "Passenger Manifest" : "Delivery Order (Surat Jalan)";
  try {
    const pdfRes = await buildDeliveryOrder(
      {
        jobId,
        game,
        jobCategory,
        marketType,
        sourceCity,
        destinationCity,
        sourceCompany,
        destinationCompany,
        cargoName,
        cargoMass,
        plannedDistanceKm,
        stops,
        totalPassengers,
        vehicleBrand,
        vehicleModel,
        fleetNumber,
        startedAt: startedDate,
      },
      driverName
    );
    attachment = {
      buffer: pdfRes.buffer,
      filename: pdfRes.filename,
      contentType: "application/pdf",
    };
    docLabel = pdfRes.documentTitle;
  } catch (pdfErr) {
    console.error(`[Discord Notifier] Failed generating ${docLabel} PDF for Job #${jobId}:`, pdfErr.message);
  }

  // 4. Send Driver DM
  const cargoFieldValue = isCoach
    ? `${marketType || "Bus Service"}${totalPassengers > 0 ? ` (${totalPassengers} Pax)` : ""}`
    : `${cargoName || "Freight Cargo"} (${cargoMass || 0} t)`;

  const userFields = [
    {
      name: isCoach ? "🚏 Terminal Awal" : "🏢 Perusahaan Awal",
      value: safeFieldValue(sourceCompany),
      inline: true,
    },
    {
      name: isCoach ? "🚏 Terminal Tujuan" : "🏭 Perusahaan Tujuan",
      value: safeFieldValue(destinationCompany),
      inline: true,
    },
    {
      name: "🗺️ Rute",
      value: safeFieldValue(`${sourceCity} → ${destinationCity} (${plannedDistanceKm || 0} Km)`),
      inline: false,
    },
    {
      name: isCoach ? "👥 Penumpang" : "🧾 Kargo",
      value: safeFieldValue(cargoFieldValue),
      inline: true,
    },
    {
      name: "🎮 Mode",
      value: safeFieldValue(String(gameMode || "sp").toUpperCase()),
      inline: true,
    },
  ];

  if (isCoach && stops.length > 0) {
    userFields.push({
      name: "🛑 Pemberhentian (Stops)",
      value: safeFieldValue(`${stops.length} Titik (${stops.map((s) => s.name).join(" → ")})`),
      inline: false,
    });
  }

  userFields.push(
    {
      name: "🔥 Status Hardcore",
      value: isHardcoreEligibleAtStart
        ? "✅ Memenuhi syarat Hardcore saat mulai"
        : `⚠️ Tidak aktif (${safeFieldValue(hardcoreDisqualifyReason || "Pengaturan profil belum lengkap", 200)})`,
      inline: false,
    },
    { name: "📆 Dimulai Pada", value: `<t:${startedUnix}:F>`, inline: true },
    { name: "🌐 World", value: safeFieldValue(game), inline: true }
  );

  const jobKindTitle = isSpecialContract
    ? "Special Contract"
    : isCoach
    ? marketType || "Coach"
    : "Regular";

  const embedUser = {
    title: `${isCoach ? "🚌" : "🚛"} ${jobKindTitle} Job Started! - Job #${jobId}`,
    url: `${WEB_URL}/jobs/${jobId}`,
    color: isCoach ? COLOR_EMERALD : COLOR_GREEN,
    description:
      `Kami mencatat bahwa Anda telah memulai job ${
        isSpecialContract ? "kontrak spesial" : isCoach ? `bus (${marketType || "Coach"})` : "reguler"
      } melalui **Nismara Companion**.\n` +
      `Pastikan untuk menyelesaikan job ini untuk mendapatkan reward dan menjaga reputasi Anda!` +
      (attachment ? `\n📄 Lampiran **${docLabel}** terlampir di pesan ini.` : "") +
      `\n\n**Detail Job:**`,
    fields: userFields,
    footer: {
      text: `${vehicleBrand || "Vehicle"} - ${vehicleModel || ""}${fleetNumber ? ` (${fleetNumber})` : ""} • Nismara Companion`,
    },
    timestamp: nowIso,
  };

  await sendUserDM(discordId, { embeds: [embedUser], attachment }).catch(() => {});

  // 2b. FUEL CONSUMPTION DM (Garage deduction + remaining tank + Market purchase)
  if (fuelReport && Number(fuelReport.fuelUsedL || 0) > 0) {
    await notifyFuelConsumption(discordId, {
      sourceCity,
      destinationCity,
      ...fuelReport,
    }).catch(() => {});
  }
}

/**
 * Silvia parity: notify driver DM (with Manifest Job / Passenger Report PDF),
 * Manager NC Log Channel, Special Contract Completed Channel, and SP1/SP Lanjutan Auto Penalty Warnings.
 */
export async function notifyJobCompleted(
  db,
  {
    user,
    jobId,
    game,
    gameMode,
    jobCategory,
    marketType,
    isSpecialContract,
    sourceCity,
    destinationCity,
    sourceCompany,
    destinationCompany,
    cargoName,
    cargoMass,
    stops = [],
    totalPassengers = 0,
    passengerSatisfaction = null,
    punctualityRate = null,
    distanceKm,
    durationSeconds,
    fuelUsedL,
    maxSpeedKmh,
    averageSpeedKmh,
    statsType,
    lateDelivery,
    vehicleBrand,
    vehicleModel,
    fleetNumber,
    vehicleDamagePct,
    trailerDamagePct,
    cargoDamagePct,
    reward,
    cost,
    discount,
    tax,
    rewardTotal,
    newTotalNC,
    xp,
    penalty,
    finesEvents = [],
    maintenancePenaltyAmount = 0,
    rentShareRate = 0,
    userBoostMultiplier = 0,
    isHardcore = false,
    hardcorePoints = 0,
    deliveryStars = 0,
    drivingScore = null,
    totalPointsBefore = 0,
    currentPenaltyPoints = 0,
    fuelReport = null,
    specialContractMeta = null,
    eventBoostMeta = null,
    seasonPass = null,
    completedAt,
  }
) {
  if (process.env.DISABLE_DISCORD_NOTIFY === "1") return;
  const discordId = String(user?.discordId || "");
  if (!discordId) return;

  const isCoach = jobCategory === "coach";
  const isCar = jobCategory === "car";
  const vehicleEmoji = isCoach ? "🚌" : isCar ? "🚗" : "🚛";
  const driverName = user?.name || "Driver";
  const completedDate = completedAt ? new Date(completedAt) : new Date();
  const completedUnix = Math.floor(completedDate.getTime() / 1000);
  const nowIso = completedDate.toISOString();
  const settings = await getGuildSettings(db);

  // 1. MANAGER LOG CHANNEL (NC Reward Report)
  if (settings?.channelLog) {
    const ncField = [];
    if (reward.base > 0) ncField.push({ name: "🪙 Base NC Earned", value: `+${reward.base} N¢`, inline: true });
    if (reward.special > 0) {
      let scVal = `+${reward.special} N¢ (2x)`;
      if (specialContractMeta?.forfeitedByRaceMiles) {
        scVal += ` • Grade ${specialContractMeta.forfeitedGrade} hangus: Race Miles`;
      }
      ncField.push({ name: "⭐ Special Contract NC Earned", value: scVal, inline: true });
    }
    if (reward.specialDrivingScore > 0) {
      const scGradeTag = specialContractMeta?.appliedGrade
        ? ` (Grade ${specialContractMeta.appliedGrade} +${Math.round((specialContractMeta.extraMultiplier || 0) * 100)}%)`
        : "";
      ncField.push({
        name: "🏅 Bonus Driving Score Kontrak",
        value: `+${reward.specialDrivingScore} N¢${scGradeTag}`,
        inline: true,
      });
    }
    if (reward.hardcore > 0) ncField.push({ name: "🔥 Hardcore Bonus Earned", value: `+${reward.hardcore} N¢`, inline: true });
    if (reward.event > 0) {
      let eventLogVal = `+${reward.event} N¢`;
      if (eventBoostMeta?.baseMultiplier > 0) {
        eventLogVal += ` (+${Math.round(eventBoostMeta.baseMultiplier * 100)}%)`;
      }
      if (eventBoostMeta?.forfeitedByRaceMiles) {
        eventLogVal += ` • Grade ${eventBoostMeta.forfeitedGrade} hangus: Race Miles`;
      }
      ncField.push({ name: "🎉 Event NC Boost Earned", value: eventLogVal, inline: true });
    }
    if (reward.eventDrivingScore > 0) {
      const evGradeTag = eventBoostMeta?.appliedGrade
        ? ` (Grade ${eventBoostMeta.appliedGrade} +${Math.round((eventBoostMeta.extraMultiplier || 0) * 100)}%)`
        : "";
      ncField.push({
        name: "🏅 Bonus Driving Score Event",
        value: `+${reward.eventDrivingScore} N¢${evGradeTag}`,
        inline: true,
      });
    }
    if (reward.userBoost > 0) ncField.push({ name: "🚀 Personal NC Boost", value: `+${reward.userBoost} N¢`, inline: true });
    if (reward.booster > 0) ncField.push({ name: "💎 Server Booster Bonus Earned", value: `+${reward.booster} N¢`, inline: true });
    if (reward.nismaraplus > 0) ncField.push({ name: "💜 Nismara Plus Bonus Earned", value: `+${reward.nismaraplus} N¢`, inline: true });
    if (reward.truckersmp > 0) ncField.push({ name: "🌐 TruckersMP Bonus", value: `+${reward.truckersmp} N¢`, inline: true });
    if (reward.haulmp > 0) ncField.push({ name: "🌐 HaulMP Bonus", value: `+${reward.haulmp} N¢`, inline: true });
    if (maintenancePenaltyAmount > 0) ncField.push({ name: "🔧 Maintenance Penalty", value: `-${maintenancePenaltyAmount} N¢`, inline: false });
    if (discount?.insurance > 0) ncField.push({ name: "🛡️ Insurance Discount", value: `-${discount.insurance} N¢`, inline: true });
    if (discount?.nismaraplus > 0) ncField.push({ name: "💜 Nismara Plus Discount", value: `-${discount.nismaraplus} N¢`, inline: true });
    if (discount?.total > 0) ncField.push({ name: "💰 Total Discount", value: `-${discount.total} N¢`, inline: true });
    if (cost.rent > 0) ncField.push({ name: "🚗 Vehicle Rental Cost", value: `-${cost.rent} N¢`, inline: true });
    if (cost.rentShare > 0) {
      const sharePct = Math.round((rentShareRate || 0.25) * 100);
      ncField.push({ name: `🤝 Owner Revenue Share (${sharePct}%)`, value: `-${cost.rentShare} N¢`, inline: true });
    }
    if (cost.service > 0) ncField.push({ name: "🔧 Vehicle Service Cost", value: `-${cost.service} N¢`, inline: true });
    if (cost.fuel > 0) ncField.push({ name: "⛽ Fuel Cost", value: `-${cost.fuel} N¢`, inline: true });
    if (cost.fines > 0) ncField.push({ name: "⛔ Traffic Fines Cost", value: `-${cost.fines} N¢`, inline: true });
    if (cost.total > 0) ncField.push({ name: "💰 Total Cost", value: `-${cost.total} N¢`, inline: true });

    const embedLogNC = {
      title: `🪙 | NC Reward Report - Job #${jobId}`,
      url: `${WEB_URL}/jobs/${jobId}`,
      color: COLOR_BLUE,
      description: `Driver: <@${discordId}> (Nismara Companion)\nTotal NC Earned: **${reward.total} N¢**\nTotal Cost: **${cost.total} N¢**\nFinal NC: **${rewardTotal} N¢**`,
      fields: ncField.slice(0, 25),
      ...(user?.image ? { thumbnail: { url: user.image } } : {}),
      footer: { text: `${game} • ${distanceKm} km • ${statsType}` },
      timestamp: nowIso,
    };
    await sendChannelMessage(settings.channelLog, { embeds: [embedLogNC] }).catch(() => {});
  }

  // 2. USER DM EMBED + PDF MANIFEST / PASSENGER TRIP REPORT
  const fields = [
    { name: "🌐 Game", value: safeFieldValue(game), inline: true },
    { name: "🗺️ Rute", value: safeFieldValue(`${sourceCity} → ${destinationCity} (${distanceKm} km)`), inline: true },
  ];

  // Earnings Breakdown
  const rewardLines = [];
  if (reward.base > 0) rewardLines.push(`• Base NC: \`+${formatNumId(reward.base)} N¢\``);
  if (reward.special > 0) {
    let scSuffix = " (2x)";
    if (specialContractMeta?.forfeitedByRaceMiles) {
      scSuffix += ` *(Bonus Grade ${specialContractMeta.forfeitedGrade} tidak aktif: Race Miles)*`;
    }
    rewardLines.push(`• Special Contract${scSuffix}: \`+${formatNumId(reward.special)} N¢\``);
  }
  if (reward.specialDrivingScore > 0) {
    const scGradeTag = specialContractMeta?.appliedGrade
      ? ` (Grade ${specialContractMeta.appliedGrade} +${Math.round((specialContractMeta.extraMultiplier || 0) * 100)}%)`
      : "";
    rewardLines.push(
      `• Bonus Driving Score Kontrak${scGradeTag}: \`+${formatNumId(reward.specialDrivingScore)} N¢\``
    );
  }
  if (reward.hardcore > 0) rewardLines.push(`• Hardcore Bonus: \`+${formatNumId(reward.hardcore)} N¢\``);
  if (reward.event > 0) {
    let eventSuffix = "";
    if (eventBoostMeta?.baseMultiplier > 0) {
      eventSuffix = ` (+${Math.round(eventBoostMeta.baseMultiplier * 100)}%)`;
    }
    if (eventBoostMeta?.forfeitedByRaceMiles) {
      eventSuffix += ` *(Bonus Grade ${eventBoostMeta.forfeitedGrade} tidak aktif: Race Miles)*`;
    }
    rewardLines.push(`• Event Boost${eventSuffix}: \`+${formatNumId(reward.event)} N¢\``);
  }
  if (reward.eventDrivingScore > 0) {
    const evGradeTag = eventBoostMeta?.appliedGrade
      ? ` (Grade ${eventBoostMeta.appliedGrade} +${Math.round((eventBoostMeta.extraMultiplier || 0) * 100)}%)`
      : "";
    rewardLines.push(
      `• Bonus Driving Score Event${evGradeTag}: \`+${formatNumId(reward.eventDrivingScore)} N¢\``
    );
  }
  if (reward.userBoost > 0) {
    const multStr = userBoostMultiplier ? ` (x${userBoostMultiplier})` : "";
    rewardLines.push(`• Personal NC Boost${multStr}: \`+${formatNumId(reward.userBoost)} N¢\``);
  }
  if (reward.booster > 0) rewardLines.push(`• Server Booster: \`+${formatNumId(reward.booster)} N¢\``);
  if (reward.nismaraplus > 0) rewardLines.push(`• Nismara Plus: \`+${formatNumId(reward.nismaraplus)} N¢\``);
  if (reward.truckersmp > 0) rewardLines.push(`• TruckersMP Bonus: \`+${formatNumId(reward.truckersmp)} N¢\``);
  if (reward.haulmp > 0) rewardLines.push(`• HaulMP Bonus: \`+${formatNumId(reward.haulmp)} N¢\``);
  if (tax?.amount > 0) {
    rewardLines.push(`• Taxes (${Math.round((tax.rate || 0) * 100)}%): \`-${formatNumId(tax.amount)} N¢\``);
  }
  if (reward.total > 0) {
    rewardLines.push(`**Total NC:** \`+${formatNumId(reward.total)} N¢\``);
  }
  if (rewardLines.length > 0) {
    fields.push({ name: "🪙 NC Earnings Breakdown", value: safeFieldValue(rewardLines.join("\n")), inline: true });
  }

  // Expenses Breakdown
  const costLines = [];
  if (cost.rent > 0) costLines.push(`• Rental Cost: \`-${formatNumId(cost.rent)} N¢\``);
  if (cost.rentShare > 0) {
    const sharePct = Math.round((rentShareRate || 0.25) * 100);
    costLines.push(`• Bagi Hasil Pemilik (${sharePct}%): \`-${formatNumId(cost.rentShare)} N¢\``);
  }
  if (cost.service > 0) costLines.push(`• Service Cost: \`-${formatNumId(cost.service)} N¢\``);
  if (discount?.total > 0) costLines.push(`• Diskon Servis: \`+${formatNumId(discount.total)} N¢\``);
  if (cost.fuel > 0) costLines.push(`• Fuel Cost: \`-${formatNumId(cost.fuel)} N¢\``);
  if (cost.fines > 0) costLines.push(`• Traffic Fines: \`-${formatNumId(cost.fines)} N¢\``);
  if (maintenancePenaltyAmount > 0) {
    costLines.push(`• Maintenance Penalty: \`-${formatNumId(maintenancePenaltyAmount)} N¢\``);
  }
  if (cost.total > 0) {
    costLines.push(`**Total Cost:** \`-${formatNumId(cost.total)} N¢\``);
  }
  if (costLines.length > 0) {
    fields.push({ name: "💸 Expenses Breakdown", value: safeFieldValue(costLines.join("\n")), inline: true });
  }

  // Coach / Hardcore / XP / Driving Score summary
  const summaryLines = [`• XP Diperoleh: **+${formatNumId(xp?.total || 0)} XP**`];
  if (isCoach && passengerSatisfaction !== null) {
    summaryLines.push(`• Kepuasan Penumpang: **${Math.round(passengerSatisfaction)}%** (${totalPassengers} pax)`);
  }
  if (isHardcore) {
    const formattedStars = Number(deliveryStars || 0)
      .toFixed(2)
      .replace(/\.?0+$/, "");
    summaryLines.push(`• Hardcore Mode: **✅ Lolos** (+${hardcorePoints} HP, ⭐ ${formattedStars}/5)`);
  }
  if (drivingScore?.score !== null && drivingScore?.score !== undefined) {
    summaryLines.push(`• Driving Score: **${drivingScore.score}** (Grade **${drivingScore.grade}**)`);
  }
  fields.push({ name: "📊 Ringkasan Performa", value: safeFieldValue(summaryLines.join("\n")), inline: false });

  // Season Pass (Nismara Pass) progress
  if (seasonPass && Number(seasonPass.xpAdded || 0) > 0) {
    fields.push({
      name: "🏆 Nismara Pass",
      value: safeFieldValue(
        `+**${formatNumId(seasonPass.xpAdded)} XP** ${seasonPass.isFinalRush ? "*(2x Rush)*" : ""} → **Level ${seasonPass.currentLevel}**`
      ),
      inline: false,
    });
  } else if (seasonPass?.capped) {
    fields.push({
      name: "🏆 Nismara Pass",
      value: safeFieldValue(`⚠️ *Batas kuota mingguan tercapai* (Level **${seasonPass.currentLevel}**)`),
      inline: false,
    });
  }

  // Penalty Breakdown
  if (penalty?.total > 0) {
    const penaltyLines = [];
    const currentMode = String(gameMode || "sp").toLowerCase();
    const ruleSet =
      currentMode === "truckersmp"
        ? "TruckersMP Damage Rule"
        : currentMode === "haulmp"
        ? "HaulMP Damage Rule"
        : "Standard Damage Rule";
    penaltyLines.push(`• Rule Set: *${ruleSet}*`);
    if (penalty.vehicle > 0) penaltyLines.push(`• Vehicle Damage: ${vehicleDamagePct}% → **${penalty.vehicle}** pts`);
    if (penalty.trailer > 0) penaltyLines.push(`• Trailer Damage: ${trailerDamagePct}% → **${penalty.trailer}** pts`);
    if (penalty.cargo > 0) penaltyLines.push(`• Cargo Damage: ${cargoDamagePct}% → **${penalty.cargo}** pts`);
    if (penalty.distance > 0) penaltyLines.push(`• Distance Penalty: ${distanceKm} Km → **${penalty.distance}** pts`);
    if (penalty.speed > 0) penaltyLines.push(`• Speed Penalty: ${statsType} → **${penalty.speed}** pts`);
    penaltyLines.push(`**Total Penalty:** **${penalty.total} points**`);

    fields.push({ name: "⚖️ Penalty Breakdown", value: safeFieldValue(penaltyLines.join("\n")), inline: false });
  }

  let description =
    penalty?.total > 0
      ? `Terimakasih telah menyelesaikan job **#${jobId}** di ${game}!\n` +
        `Pekerjaan kamu dikategorikan sebagai ${isSpecialContract ? "Special Contract Job" : isCoach ? "Coach Trip" : "Standard Job"}.\n\n` +
        `Kamu mendapatkan total penghasilan 🪙 **${formatNumId(rewardTotal)} N¢**\n` +
        `Saldo NC kamu sekarang adalah **${formatNumId(newTotalNC)} N¢**.\n` +
        `⚠️ Namun, terdapat beberapa pelanggaran selama job berlangsung.\n` +
        `Kamu menerima **${penalty.total} penalty points** dari job ini (total penalti saat ini: **${currentPenaltyPoints} points**).`
      : `Terimakasih telah menyelesaikan job **#${jobId}** di ${game}!\n` +
        `Pekerjaan kamu dikategorikan sebagai ${isSpecialContract ? "Special Contract Job" : isCoach ? "Coach Trip" : "Standard Job"}.\n\n` +
        `Kamu mendapatkan total penghasilan 🪙 **${formatNumId(rewardTotal)} N¢**\n` +
        `Saldo NC kamu sekarang adalah **${formatNumId(newTotalNC)} N¢**.\n` +
        `🎉 Kamu tidak menerima penalty apapun dari job ini!`;

  if (maintenancePenaltyAmount > 0) {
    description += `\n\n🚨 **PERINGATAN:** Kamu dikenakan penalti pemotongan pendapatan sebesar **50% (-${formatNumId(maintenancePenaltyAmount)} N¢)** karena menggunakan kendaraan armada yang belum diservis (\`need_maintenance\` / \`onservice\`)!`;
  }

  let attachment = null;
  let reportLabel = isCoach ? "Passenger Trip Report" : "Manifest Job";
  try {
    const pdfRes = await buildJobInvoice({
      job: {
        jobId,
        game,
        jobCategory,
        marketType,
        sourceCity,
        destinationCity,
        sourceCompany,
        destinationCompany,
        cargoName,
        cargoMass,
        stops,
        totalPassengers,
        passengerSatisfaction,
        punctualityRate,
        distanceKm,
        durationSeconds,
        fuelUsedL,
        maxSpeedKmh,
        averageSpeedKmh,
        statsType,
        lateDelivery,
        vehicleBrand,
        vehicleModel,
        fleetNumber,
        vehicleDamagePct,
        trailerDamagePct,
        cargoDamagePct,
        deliveryStars,
        taxRate: tax?.rate || 0,
        taxAmount: tax?.amount || 0,
        completedAt: completedDate,
      },
      reward,
      cost,
      discount,
      rewardTotal,
      totalCurrency: newTotalNC,
      driverName,
      penaltyDetails: {
        ...penalty,
        maintenance: maintenancePenaltyAmount,
        finesEvents,
      },
      rentShareRate,
      drivingScoreMeta: {
        specialContractMeta,
        eventBoostMeta,
      },
    });
    attachment = {
      buffer: pdfRes.buffer,
      filename: pdfRes.filename,
      contentType: "application/pdf",
    };
    reportLabel = pdfRes.documentTitle;
  } catch (pdfErr) {
    console.error(`[Discord Notifier] Failed generating ${reportLabel} PDF for Job #${jobId}:`, pdfErr.message);
  }

  const embedUser = {
    title: `💼 | Laporan Pekerjaan Selesai - Job #${jobId}`,
    url: `${WEB_URL}/jobs/${jobId}`,
    color: penalty?.total > 0 ? COLOR_RED : COLOR_GREEN,
    description,
    fields,
    footer: {
      text: `Untuk informasi lebih detail kamu bisa download ${reportLabel} yang sudah dikirim di atas`,
    },
    timestamp: nowIso,
  };

  await sendUserDM(discordId, { embeds: [embedUser], attachment }).catch(() => {});

  // 2b. FUEL CONSUMPTION DM (Garage deduction + remaining tank + Market purchase)
  if (fuelReport && Number(fuelReport.fuelUsedL || 0) > 0) {
    await notifyFuelConsumption(discordId, {
      sourceCity,
      destinationCity,
      ...fuelReport,
    }).catch(() => {});
  }

  // 3. SPECIAL CONTRACT COMPLETED EMBED TO CONTRACT CHANNEL
  if (isSpecialContract && settings?.contractChannel) {
    const scEmbed = {
      title: `${isCoach ? "🚌" : "📦"} Special Contract Completed! - #${jobId}`,
      url: `${WEB_URL}/jobs/${jobId}`,
      color: COLOR_GREEN,
      author: {
        name: driverName,
        ...(user?.image ? { icon_url: user.image } : {}),
      },
      ...(user?.image ? { thumbnail: { url: user.image } } : {}),
      fields: [
        { name: "🌐 World", value: safeFieldValue(game), inline: true },
        { name: isCoach ? "🚏 Asal" : "🏢 Asal", value: safeFieldValue(sourceCompany), inline: true },
        { name: isCoach ? "🚏 Tujuan" : "🏭 Tujuan", value: safeFieldValue(destinationCompany), inline: true },
        { name: "🚚 Rute", value: safeFieldValue(`${sourceCity} → ${destinationCity} (${distanceKm} km)`), inline: false },
        {
          name: isCoach ? "👥 Penumpang" : "📦 Kargo",
          value: isCoach ? `${totalPassengers} pax (${stops.length} stops)` : `${cargoName} (${cargoMass}t)`,
          inline: true,
        },
        { name: "⏱️ Durasi", value: formatDuration(durationSeconds), inline: true },
        { name: "💰 Nismara Coin Didapat", value: `${formatNumId(reward.total)} N¢`, inline: true },
        { name: "📊 Tipe Statistik", value: safeFieldValue(statsType), inline: true },
        { name: "🗓️ Waktu Selesai", value: `<t:${completedUnix}:F>`, inline: true },
        ...(deliveryStars > 0 ? [{ name: "⭐ Rating Pengiriman", value: `${deliveryStars}/5`, inline: true }] : []),
        ...(hardcorePoints > 0 ? [{ name: "🏆 Hardcore Points", value: `${hardcorePoints} points`, inline: true }] : []),
      ],
      footer: { text: "Nismara Companion Tracker" },
      timestamp: nowIso,
    };

    await sendChannelMessage(settings.contractChannel, {
      content: `✅ **${driverName}** telah menyelesaikan Special Contract!`,
      embeds: [scEmbed],
    }).catch(() => {});
  }

  // 4. AUTO PENALTY WARNING (SP1 & SP Lanjutan — Silvia parity)
  if (currentPenaltyPoints >= WARNING_THRESHOLD && totalPointsBefore < WARNING_THRESHOLD) {
    const sp1Embed = {
      title: "⚠️ SP1 Peringatan Pelanggaran Driver",
      description:
        `Hai <@${discordId}>,\nKami mencatat bahwa akumulasi poin penalti kamu telah mencapai **${currentPenaltyPoints} poin**.\n` +
        `Ini adalah SP 1 dari kami,\n\n💡 **Tips:** Mengemudilah lebih berhati-hati, ikuti rambu lalu lintas, dan hindari merusak kargo!\n\n` +
        `Hubungi Management bila ada pertanyaan lebih lanjut.`,
      color: COLOR_SP1,
      timestamp: nowIso,
    };
    await sendUserDM(discordId, { embeds: [sp1Embed] }).catch(() => {});
    if (settings?.channelLog) {
      await sendChannelMessage(settings.channelLog, {
        content: `⚠️ **WARNING SP1:** Driver <@${discordId}> telah mencapai limit warning poin penalti (${currentPenaltyPoints} points).`,
      }).catch(() => {});
    }
  } else if (
    currentPenaltyPoints >= WARNING_THRESHOLD &&
    currentPenaltyPoints >= totalPointsBefore + WARNING_PENALTY_ADD
  ) {
    const sp2Embed = {
      title: "🚨 SP Lanjutan Peringatan Pelanggaran Driver",
      description:
        `Hai <@${discordId}>,\nKami mencatat bahwa akumulasi poin penalti kamu telah bertambah secara signifikan dan saat ini mencapai **${currentPenaltyPoints} poin**.\n` +
        `Ini adalah SP berkelanjutan dari kami,\n\nHubungi Management bila ada pertanyaan lebih lanjut atau kamu akan menerima hukuman fatal.`,
      color: COLOR_SP2,
      timestamp: nowIso,
    };
    await sendUserDM(discordId, { embeds: [sp2Embed] }).catch(() => {});
    if (settings?.channelLog) {
      await sendChannelMessage(settings.channelLog, {
        content: `🚨 **WARNING SP LANJUTAN:** Driver <@${discordId}> poin penalti bertambah signifikan, total saat ini ${currentPenaltyPoints} points.`,
      }).catch(() => {});
    }
  }
}
