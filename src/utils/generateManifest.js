import PDFDocument from "pdfkit";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { isCoachJob, calcTotalPassengers } from "./coachHelper.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ASSETS_DIR = path.join(__dirname, "../assets");
const DEFAULT_LOGO_PATH = path.join(ASSETS_DIR, "images/nismara-logo.png");

/**
 * Generates the official post-trip PDF settlement report:
 * - Truck / Logistics: "Manifest-Job-<jobId>-<driver>.pdf" (DELIVERED)
 * - Coaches / Bus:     "Passenger-Report-<jobId>-<driver>.pdf" (ARRIVED)
 *
 * Returns `{ buffer, filename, documentTitle }`.
 */
export async function buildJobInvoice({
  job,
  reward,
  cost,
  discount,
  rewardTotal,
  totalCurrency,
  driverName = "Driver",
  companyLogoUrl = null,
  penaltyDetails = {},
  rentShareRate = 0,
  drivingScoreMeta = null,
}) {
  const isCoach = isCoachJob(job);
  const jobId = String(job.jobId || job.id || "0");
  const safeDriver = String(driverName || "Driver").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "Driver";
  const filename = isCoach
    ? `Passenger-Report-${jobId}-${safeDriver}.pdf`
    : `Manifest-Job-${jobId}-${safeDriver}.pdf`;
  const documentTitle = isCoach ? "Passenger Trip Report" : "Manifest Job";

  const buffer = await new Promise(async (resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: "A4", margin: 0 });
      const buffers = [];

      const fontRegular = path.join(ASSETS_DIR, "fonts/GoogleSans-Regular.ttf");
      const fontBold = path.join(ASSETS_DIR, "fonts/GoogleSans-Bold.ttf");
      const fontSignature = path.join(ASSETS_DIR, "fonts/amsterdam-handwriting.regular.ttf");

      doc.registerFont("GoogleSans", fontRegular);
      doc.registerFont("GoogleSans-Bold", fontBold);
      doc.registerFont("Handwriting", fontSignature);

      doc.on("data", (chunk) => buffers.push(chunk));
      doc.on("error", reject);
      doc.on("end", () => resolve(Buffer.concat(buffers)));

      const bgWhite = "#ffffff";
      const boxBg = "#f8fafc";
      const borderLine = "#cbd5e1";
      const textBlack = "#0f172a";
      const textGray = "#475569";
      const accentColor = isCoach ? "#047857" : "#3730a3";
      const successGreen = "#16a34a";
      const failRed = "#dc2626";

      doc.rect(0, 0, doc.page.width, doc.page.height).fill(bgWhite);

      const formatTime = (seconds) => {
        const total = Math.max(0, Math.round(Number(seconds || 0)));
        if (!total) return "N/A";
        const h = Math.floor(total / 3600);
        const m = Math.floor((total % 3600) / 60);
        const s = total % 60;
        return `${h}h ${m}m ${s}s`;
      };

      const marginX = 40;
      let startY = 40;

      let logoBuffer = null;
      if (companyLogoUrl) {
        try {
          const response = await fetch(companyLogoUrl, { signal: AbortSignal.timeout(4000) });
          if (response.ok) {
            logoBuffer = Buffer.from(await response.arrayBuffer());
          }
        } catch {
          // fallback below
        }
      }
      if (!logoBuffer && fs.existsSync(DEFAULT_LOGO_PATH)) {
        logoBuffer = fs.readFileSync(DEFAULT_LOGO_PATH);
      }

      // 1. HEADER & BRANDING (PAGE 1)
      let textOffsetX = marginX;
      if (logoBuffer) {
        try {
          doc.image(logoBuffer, marginX, startY - 5, { width: 50, height: 50 });
          textOffsetX = marginX + 65;
        } catch {
          textOffsetX = marginX;
        }
      }

      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(24)
        .text("NISMARA TRANSPORT", textOffsetX, startY);
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(10)
        .text(
          isCoach ? "OFFICIAL PASSENGER TRIP REPORT" : "More Than Just a Transport",
          textOffsetX,
          startY + 28
        );
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(8)
        .text(
          `Nismara Companion Tracker | ${job.game || "Euro Truck Simulator 2"}`,
          textOffsetX,
          startY + 45
        );

      const isLate = Boolean(job.lateDelivery);
      const statusText = isLate ? (isCoach ? "DELAYED" : "LATE DELIVERY") : "ON-TIME";
      const statusColor = isLate ? failRed : successGreen;
      const statusBg = isLate ? "#fef2f2" : "#f0fdf4";

      doc.fillColor(statusBg)
        .strokeColor(statusColor)
        .lineWidth(1.5)
        .roundedRect(doc.page.width - 135, startY, 95, 22, 4)
        .fillAndStroke();
      doc.fillColor(statusColor)
        .font("GoogleSans-Bold")
        .fontSize(10)
        .text(statusText, doc.page.width - 135, startY + 6, { width: 95, align: "center" });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(7)
        .text(isCoach ? "ARRIVAL STATUS" : "DELIVERY STATUS", doc.page.width - 135, startY + 28, {
          width: 95,
          align: "center",
        });
      doc.lineWidth(1);

      startY += 75;

      // 2. QUICK PERFORMANCE STATS
      const boxWidth = (doc.page.width - marginX * 2) / 4;
      doc.fillColor(boxBg)
        .strokeColor(borderLine)
        .rect(marginX, startY, doc.page.width - marginX * 2, 55)
        .fillAndStroke();

      for (let i = 1; i < 4; i++) {
        doc.moveTo(marginX + boxWidth * i, startY)
          .lineTo(marginX + boxWidth * i, startY + 55)
          .strokeColor(borderLine)
          .stroke();
      }

      const penaltyPoints = penaltyDetails?.total || 0;
      const ratingVal = job.deliveryStars > 0 ? `${job.deliveryStars} / 5` : "N/A";
      const stats = [
        isCoach
          ? {
              label: "SATISFACTION",
              val: `${Math.round(Number(job.passengerSatisfaction ?? 100))}%`,
              color: textBlack,
            }
          : {
              label: "VEHICLE DAMAGE",
              val: `${job.vehicleDamagePct || 0}%`,
              color: textBlack,
            },
        { label: "DISTANCE", val: `${job.distanceKm || 0} km`, color: textBlack },
        { label: "RATING", val: ratingVal, color: textBlack },
        {
          label: "PENALTY",
          val: `${penaltyPoints} pts`,
          color: penaltyPoints > 0 ? failRed : successGreen,
        },
      ];

      stats.forEach((stat, i) => {
        doc.fillColor(stat.color)
          .font("GoogleSans-Bold")
          .fontSize(13)
          .text(stat.val, marginX + boxWidth * i, startY + 12, { width: boxWidth, align: "center" });
        doc.fillColor(textGray)
          .font("GoogleSans-Bold")
          .fontSize(7)
          .text(stat.label, marginX + boxWidth * i, startY + 32, { width: boxWidth, align: "center" });
      });

      startY += 75;

      // 3. DRIVER & VEHICLE INFO
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text("1. DRIVER INFORMATION", 40, startY);
      doc.text(isCoach ? "2. COACH SPECIFICATION" : "2. VEHICLE SPECIFICATION", 305, startY);

      doc.fillColor(boxBg).strokeColor(borderLine).rect(40, startY + 15, 250, 55).fillAndStroke();
      doc.fillColor(boxBg).strokeColor(borderLine).rect(305, startY + 15, 250, 55).fillAndStroke();

      doc.fillColor(textGray).font("GoogleSans-Bold").fontSize(7).text("DRIVER NAME", 55, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text(String(driverName || "Driver"), 55, startY + 38, { width: 220 });

      const brand = job.vehicleBrand || (isCoach ? "Company Coach" : "Rental Truck");
      const model = job.vehicleModel || (isCoach ? "Bus" : "Quick Job");
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "COACH MODEL" : "VEHICLE MODEL", 320, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text(`${brand} - ${model}`, 320, startY + 38, { width: 220 });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(8)
        .text(`Fleet Number: ${job.fleetNumber || (isCoach ? "Company Bus" : "Rental Truck")}`, 320, startY + 53);

      startY += 85;

      // 4. SOURCE & DESTINATION
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(isCoach ? "3. DEPARTURE & ARRIVAL TERMINALS" : "3. SOURCE AND DESTINATION", 40, startY);
      doc.fillColor(bgWhite).strokeColor(borderLine).rect(40, startY + 15, 515, 65).stroke();
      doc.moveTo(297.5, startY + 15).lineTo(297.5, startY + 80).strokeColor(borderLine).stroke();

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "DEPARTURE TERMINAL (FROM)" : "SHIPPER (FROM)", 55, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(12)
        .text(job.sourceCompany || "N/A", 55, startY + 40, { width: 230 });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(10)
        .text(job.sourceCity || "N/A", 55, startY + 56, { width: 230 });

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "FINAL TERMINAL (TO)" : "CONSIGNEE (TO)", 312, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(12)
        .text(job.destinationCompany || "N/A", 312, startY + 40, { width: 230 });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(10)
        .text(job.destinationCity || "N/A", 312, startY + 56, { width: 230 });

      startY += 95;

      // 5. CARGO / PASSENGER MISSION DESCRIPTION
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(isCoach ? "4. PASSENGER & TRIP DESCRIPTION" : "4. CARGO & MISSION DESCRIPTION", 40, startY);
      doc.fillColor(bgWhite).strokeColor(borderLine).rect(40, startY + 15, 515, 110).stroke();

      doc.moveTo(40, startY + 51).lineTo(555, startY + 51).strokeColor(borderLine).stroke();
      doc.moveTo(40, startY + 87).lineTo(555, startY + 87).strokeColor(borderLine).stroke();
      doc.moveTo(211, startY + 15).lineTo(211, startY + 125).strokeColor(borderLine).stroke();
      doc.moveTo(383, startY + 15).lineTo(383, startY + 125).strokeColor(borderLine).stroke();

      const gridY1 = startY + 23;
      const gridY2 = startY + 60;
      const gridY3 = startY + 95;

      const stops = Array.isArray(job.stops) ? job.stops : [];
      const totalPax = Number(job.totalPassengers || 0) || calcTotalPassengers(stops);
      const stopsCount = stops.length;

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "SERVICE TYPE" : "CARGO NAME", 55, gridY1);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(10)
        .text(isCoach ? job.marketType || "Bus Company Job" : job.cargoName || "N/A", 55, gridY1 + 12, {
          width: 145,
        });

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "PASSENGERS / STOPS" : "WEIGHT", 226, gridY1);
      doc.fillColor(textBlack)
        .font("GoogleSans")
        .fontSize(10)
        .text(isCoach ? `${totalPax} Pax (${stopsCount} Stops)` : `${job.cargoMass || 0} Tons`, 226, gridY1 + 12);

      doc.fillColor(textGray).font("GoogleSans-Bold").fontSize(7).text("DRIVEN DISTANCE", 398, gridY1);
      doc.fillColor(textBlack).font("GoogleSans").fontSize(10).text(`${job.distanceKm || 0} Km`, 398, gridY1 + 12);

      doc.fillColor(textGray).font("GoogleSans-Bold").fontSize(7).text("DRIVING TIME", 55, gridY2);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(10)
        .text(formatTime(job.durationSeconds), 55, gridY2 + 12);

      const deliveryDate = new Date(job.completedAt || Date.now()).toLocaleDateString("id-ID", {
        timeZone: "Asia/Jakarta",
      });
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "ARRIVAL DATE" : "DELIVERY DATE", 226, gridY2);
      doc.fillColor(textBlack).font("GoogleSans").fontSize(10).text(deliveryDate, 226, gridY2 + 12);

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "MANIFEST NUMBER" : "CONTRACT NUMBER", 398, gridY2);
      doc.fillColor(textBlack).font("GoogleSans-Bold").fontSize(10).text(`#${jobId}`, 398, gridY2 + 12);

      const fuelUsedL = Number(job.fuelUsedL || 0);
      const fuelEco = job.distanceKm > 0 && fuelUsedL > 0 ? ((fuelUsedL / job.distanceKm) * 100).toFixed(1) : "-";
      doc.fillColor(textGray).font("GoogleSans-Bold").fontSize(7).text("FUEL USED", 55, gridY3);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(10)
        .text(`${fuelUsedL.toFixed(1)} L`, 55, gridY3 + 12);
      doc.fillColor(textGray).font("GoogleSans-Bold").fontSize(7).text("FUEL EFFICIENCY", 226, gridY3);
      doc.fillColor(textBlack).font("GoogleSans").fontSize(10).text(`${fuelEco} L/100km`, 226, gridY3 + 12);
      doc.fillColor(textGray).font("GoogleSans-Bold").fontSize(7).text("MAX SPEED", 398, gridY3);
      doc.fillColor(textBlack)
        .font("GoogleSans")
        .fontSize(10)
        .text(`${Math.round(Number(job.maxSpeedKmh || 0))} km/h`, 398, gridY3 + 12);

      startY += 140;

      // 6. FINANCIAL & NC REPORTS
      doc.fillColor(accentColor).font("GoogleSans-Bold").fontSize(9).text("5. FINANCIAL & NC REPORTS", 40, startY);

      const earningRows = [];
      if (reward.base > 0) earningRows.push(["Base Reward", `${reward.base} N¢`]);
      if (reward.special > 0) earningRows.push(["Special Contract (2x)", `${reward.special} N¢`]);
      if (reward.specialDrivingScore > 0) {
        const scMeta = drivingScoreMeta?.specialContractMeta;
        const scTag = scMeta?.appliedGrade
          ? ` (Grade ${scMeta.appliedGrade} +${Math.round((scMeta.extraMultiplier || 0) * 100)}%)`
          : "";
        earningRows.push([`Driving Score Kontrak${scTag}`, `${reward.specialDrivingScore} N¢`]);
      }
      if (reward.hardcore > 0) earningRows.push(["Hardcore Bonus", `${reward.hardcore} N¢`]);
      if (reward.event > 0) {
        const evMeta = drivingScoreMeta?.eventBoostMeta;
        const basePct = evMeta ? Math.round((evMeta.baseMultiplier || 0) * 100) : 0;
        const evTag = basePct > 0 ? ` (+${basePct}%)` : "";
        earningRows.push([`Event Boost${evTag}`, `${reward.event} N¢`]);
      }
      if (reward.eventDrivingScore > 0) {
        const evMeta = drivingScoreMeta?.eventBoostMeta;
        const evTag = evMeta?.appliedGrade
          ? ` (Grade ${evMeta.appliedGrade} +${Math.round((evMeta.extraMultiplier || 0) * 100)}%)`
          : "";
        earningRows.push([`Driving Score Event${evTag}`, `${reward.eventDrivingScore} N¢`]);
      }
      if (reward.userBoost > 0) earningRows.push(["Personal NC Boost", `${reward.userBoost} N¢`]);
      if (reward.truckersmp > 0) earningRows.push(["TruckersMP Driver", `${reward.truckersmp} N¢`]);
      if (reward.haulmp > 0) earningRows.push(["HaulMP Driver", `${reward.haulmp} N¢`]);
      if (reward.nismaraplus > 0) earningRows.push(["Nismara Plus Member", `${reward.nismaraplus} N¢`]);
      if (reward.booster > 0) earningRows.push(["Server Booster", `${reward.booster} N¢`]);
      if (discount?.insurance > 0) earningRows.push(["Insurance Cover", `${discount.insurance} N¢`]);
      if (discount?.nismaraplus > 0) earningRows.push(["Nismara+ Service Cover", `${discount.nismaraplus} N¢`]);

      const deductionRows = [];
      if (cost.rent > 0) deductionRows.push(["Vehicle Rental", `-${cost.rent} N¢`]);
      if (cost.rentShare > 0) {
        const sharePct = Math.round((rentShareRate || 0.25) * 100);
        deductionRows.push([`Owner Revenue Share (${sharePct}%)`, `-${cost.rentShare} N¢`]);
      }
      if (cost.service > 0) deductionRows.push(["Service & Damage", `-${cost.service} N¢`]);
      if (cost.fuel > 0) deductionRows.push(["Fuel Cost", `-${cost.fuel} N¢`]);
      if (cost.fines > 0) deductionRows.push(["Traffic Fines", `-${cost.fines} N¢`]);
      if (job.taxAmount > 0) {
        deductionRows.push([`Income Tax (${Math.round((job.taxRate || 0) * 100)}%)`, `-${job.taxAmount} N¢`]);
      }
      if (penaltyDetails?.maintenance > 0) {
        deductionRows.push(["Fleet Penalty", `-${penaltyDetails.maintenance} N¢`]);
      }

      const maxItems = Math.max(earningRows.length, deductionRows.length, 2);
      const netProfitY = startY + 40 + maxItems * 15 + 5;
      const mainBoxHeight = netProfitY - (startY + 15) + 35;

      doc.fillColor(bgWhite).strokeColor(borderLine).rect(40, startY + 15, 515, mainBoxHeight).stroke();
      doc.moveTo(297.5, startY + 15).lineTo(297.5, netProfitY).strokeColor(borderLine).stroke();

      doc.fillColor(successGreen).font("GoogleSans-Bold").fontSize(8).text("EARNINGS (+)", 55, startY + 25);
      let incY = startY + 40;
      doc.fillColor(textBlack).font("GoogleSans").fontSize(9);
      for (const [label, val] of earningRows) {
        doc.text(label, 55, incY, { width: 165 });
        doc.text(val, 220, incY, { width: 65, align: "right" });
        incY += 15;
      }

      doc.fillColor(failRed).font("GoogleSans-Bold").fontSize(8).text("DEDUCTIONS (-)", 312, startY + 25);
      let expY = startY + 40;
      doc.fillColor(textBlack).font("GoogleSans").fontSize(9);
      for (const [label, val] of deductionRows) {
        doc.text(label, 312, expY, { width: 165 });
        doc.text(val, 475, expY, { width: 65, align: "right" });
        expY += 15;
      }

      const netColor = rewardTotal >= 0 ? "#f0fdf4" : "#fef2f2";
      const netText = rewardTotal >= 0 ? successGreen : failRed;
      doc.fillColor(netColor).strokeColor(borderLine).rect(40, netProfitY, 515, 35).fillAndStroke();
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text("NET PROFIT (FINAL NC)", 55, netProfitY + 12);
      doc.fillColor(netText).text(`${rewardTotal} N¢`, 390, netProfitY + 12, { width: 150, align: "right" });

      // PAGE 2: DAMAGE, PENALTIES, FINES & SIGNATURE
      doc.addPage();
      doc.rect(0, 0, doc.page.width, doc.page.height).fill(bgWhite);
      let p2Y = 40;

      doc.fillColor(textBlack).font("GoogleSans-Bold").fontSize(18).text("SUPPLEMENTARY REPORT", marginX, p2Y);
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(9)
        .text(`Job Reference: #${jobId} (${job.statsType || "Real Miles"})`, marginX, p2Y + 22);
      p2Y += 60;

      // 6. INCIDENT & DAMAGE / COACH COMFORT BREAKDOWN
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(isCoach ? "6. BUS CONDITION & PASSENGER QUALITY" : "6. INCIDENT & DAMAGE BREAKDOWN", 40, p2Y);
      doc.fillColor(boxBg).strokeColor(borderLine).rect(40, p2Y + 15, 515, 75).fillAndStroke();

      const colW = 515 / 3;
      doc.moveTo(40 + colW, p2Y + 15).lineTo(40 + colW, p2Y + 90).strokeColor(borderLine).stroke();
      doc.moveTo(40 + colW * 2, p2Y + 15).lineTo(40 + colW * 2, p2Y + 90).strokeColor(borderLine).stroke();

      const metricCols = isCoach
        ? [
            {
              title: "COACH DAMAGE",
              val: `${job.vehicleDamagePct || 0}%`,
              isBad: (job.vehicleDamagePct || 0) > 0,
            },
            {
              title: "SATISFACTION",
              val: `${Math.round(Number(job.passengerSatisfaction ?? 100))}%`,
              isBad: Number(job.passengerSatisfaction ?? 100) < 75,
            },
            {
              title: "PUNCTUALITY",
              val: `${Math.round(Number(job.punctualityRate ?? 100))}%`,
              isBad: Number(job.punctualityRate ?? 100) < 80,
            },
          ]
        : [
            { title: "VEHICLE DAMAGE", val: `${job.vehicleDamagePct || 0}%`, isBad: (job.vehicleDamagePct || 0) > 0 },
            { title: "TRAILER DAMAGE", val: `${job.trailerDamagePct || 0}%`, isBad: (job.trailerDamagePct || 0) > 0 },
            { title: "CARGO DAMAGE", val: `${job.cargoDamagePct || 0}%`, isBad: (job.cargoDamagePct || 0) > 0 },
          ];

      metricCols.forEach((col, i) => {
        const xPos = 40 + colW * i;
        doc.fillColor(textGray)
          .font("GoogleSans-Bold")
          .fontSize(8)
          .text(col.title, xPos, p2Y + 30, { width: colW, align: "center" });
        doc.fillColor(col.isBad ? failRed : successGreen)
          .font("GoogleSans-Bold")
          .fontSize(16)
          .text(col.val, xPos, p2Y + 45, { width: colW, align: "center" });
      });

      p2Y += 115;

      // 7. PENALTY POINTS BREAKDOWN
      doc.fillColor(accentColor).font("GoogleSans-Bold").fontSize(9).text("7. PENALTY POINTS BREAKDOWN", 40, p2Y);

      if (!penaltyDetails || penaltyDetails.total === 0) {
        doc.fillColor("#f0fdf4").strokeColor(successGreen).rect(40, p2Y + 15, 515, 50).fillAndStroke();
        doc.fillColor(successGreen)
          .font("GoogleSans-Bold")
          .fontSize(11)
          .text("Excellent Driving! No penalties recorded for this job.", 40, p2Y + 32, {
            width: 515,
            align: "center",
          });
      } else {
        doc.fillColor("#fef2f2").strokeColor(failRed).rect(40, p2Y + 15, 515, 140).fillAndStroke();
        let penY = p2Y + 30;
        doc.fillColor(textBlack).font("GoogleSans-Bold").fontSize(10).text("Violations Detected:", 60, penY);
        penY += 20;

        doc.font("GoogleSans").fontSize(9);
        const rules = [
          { name: "Vehicle Damage Limit Exceeded", pts: penaltyDetails.vehicle },
          { name: "Trailer Damage Limit Exceeded", pts: penaltyDetails.trailer },
          { name: "Cargo Damage Limit Exceeded", pts: penaltyDetails.cargo },
          { name: `Speeding Violation (${job.statsType || "Race Miles"})`, pts: penaltyDetails.speed },
          { name: "Minimum Distance Violation", pts: penaltyDetails.distance },
        ];

        for (const rule of rules) {
          if (rule.pts > 0) {
            doc.fillColor(failRed).text(`• ${rule.name}`, 65, penY);
            doc.text(`+${rule.pts} pts`, 450, penY, { width: 80, align: "right" });
            penY += 15;
          }
        }

        doc.moveTo(60, penY + 5).lineTo(530, penY + 5).strokeColor("#fca5a5").stroke();
        doc.fillColor(failRed).font("GoogleSans-Bold").fontSize(11).text("TOTAL PENALTY POINTS", 60, penY + 15);
        doc.text(`${penaltyDetails.total} pts`, 450, penY + 15, { width: 80, align: "right" });
      }

      let nextY = !penaltyDetails || penaltyDetails.total === 0 ? p2Y + 85 : p2Y + 175;

      // 8. TRAFFIC FINES DETAILS
      if (Array.isArray(penaltyDetails?.finesEvents) && penaltyDetails.finesEvents.length > 0) {
        doc.fillColor(accentColor).font("GoogleSans-Bold").fontSize(9).text("8. TRAFFIC FINES DETAILS", 40, nextY);
        const shownFines = penaltyDetails.finesEvents.slice(0, 10);
        const boxHeight = 40 + shownFines.length * 15;
        doc.fillColor("#fef2f2").strokeColor(failRed).rect(40, nextY + 15, 515, boxHeight).fillAndStroke();

        let fineY = nextY + 30;
        doc.fillColor(textBlack).font("GoogleSans-Bold").fontSize(10).text("Recorded Fines:", 60, fineY);
        fineY += 20;

        doc.font("GoogleSans").fontSize(9);
        for (const fine of shownFines) {
          doc.fillColor(failRed).text(`• ${fine.offenceName}`, 65, fineY);
          doc.text(`-${fine.amount} N¢`, 450, fineY, { width: 80, align: "right" });
          fineY += 15;
        }
        nextY += boxHeight + 35;
      }

      // 9. FOOTER & SIGNATURE
      const finalY = Math.min(720, nextY + 30);

      doc.moveTo(40, finalY + 30).lineTo(200, finalY + 30).strokeColor(borderLine).stroke();
      const sigFontSize = driverName.length > 15 ? 15 : driverName.length > 10 ? 18 : 21;
      doc.fillColor(textBlack)
        .font("Handwriting")
        .fontSize(sigFontSize)
        .text(String(driverName || "Driver"), 40, finalY - 20, { width: 160, align: "center" });
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text("DIGITAL SIGNATURE", 40, finalY + 35, { width: 160, align: "center" });

      doc.strokeColor(textBlack).lineWidth(2).rect(410, finalY - 10, 130, 35).stroke();
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(16)
        .text(isCoach ? "ARRIVED" : "DELIVERED", 410, finalY, { width: 130, align: "center" });
      doc.lineWidth(1);

      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(8)
        .text(`Total Current Balance: ${Number(totalCurrency || 0).toLocaleString("id-ID")} N¢`, 40, finalY + 65, {
          width: 515,
          align: "center",
        });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });

  return { buffer, filename, documentTitle };
}
