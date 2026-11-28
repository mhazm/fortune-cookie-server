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
 * Generates an official PDF dispatch document at job start:
 * - Truck / Logistics: "Delivery Order" (Surat Jalan, DO-<jobId>)
 * - Coaches / Bus:     "Passenger Manifest" (Daftar Perjalanan Bus, PM-<jobId>)
 *
 * Returns `{ buffer, filename, documentTitle }`.
 */
export async function buildDeliveryOrder(job, driverName = "Driver", companyLogoUrl = null) {
  const isCoach = isCoachJob(job);
  const jobId = String(job.jobId || job.id || "0");
  const safeDriver = String(driverName || "Driver").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "Driver";
  const filename = isCoach
    ? `Passenger-Manifest-${jobId}-${safeDriver}.pdf`
    : `Delivery-Order-${jobId}-${safeDriver}.pdf`;
  const documentTitle = isCoach ? "Passenger Manifest" : "Delivery Order";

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
      const dispatchColor = isCoach ? "#10b981" : "#eab308";
      const dispatchBg = isCoach ? "#ecfdf5" : "#fefce8";

      doc.rect(0, 0, doc.page.width, doc.page.height).fill(bgWhite);

      const marginX = 40;
      let startY = 40;

      // Logo: remote URL if provided, fallback to bundled Nismara logo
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

      // 1. HEADER & BRANDING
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
          isCoach
            ? "OFFICIAL PASSENGER MANIFEST / DAFTAR PERJALANAN BUS"
            : "OFFICIAL DELIVERY ORDER / SURAT JALAN",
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

      // Status Badge
      doc.fillColor(dispatchBg)
        .strokeColor(dispatchColor)
        .lineWidth(1.5)
        .roundedRect(doc.page.width - 135, startY, 95, 22, 4)
        .fillAndStroke();
      doc.fillColor(dispatchColor)
        .font("GoogleSans-Bold")
        .fontSize(10)
        .text(isCoach ? "BOARDING" : "DISPATCHED", doc.page.width - 135, startY + 6, {
          width: 95,
          align: "center",
        });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(7)
        .text("DOCUMENT STATUS", doc.page.width - 135, startY + 28, {
          width: 95,
          align: "center",
        });
      doc.lineWidth(1);

      startY += 80;

      // 2. DOCUMENT INFO
      doc.fillColor(boxBg)
        .strokeColor(borderLine)
        .rect(marginX, startY, doc.page.width - marginX * 2, 45)
        .fillAndStroke();
      doc.moveTo(doc.page.width / 2, startY)
        .lineTo(doc.page.width / 2, startY + 45)
        .strokeColor(borderLine)
        .stroke();

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "PASSENGER MANIFEST NO." : "DELIVERY ORDER NO.", marginX + 15, startY + 10);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(12)
        .text(`${isCoach ? "PM" : "DO"}-${jobId}`, marginX + 15, startY + 22);

      const startDate = new Date(job.startedAt || job.created_at || Date.now()).toLocaleString("id-ID", {
        dateStyle: "full",
        timeStyle: "short",
        timeZone: "Asia/Jakarta",
      });
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "DEPARTURE DISPATCH TIME" : "DISPATCH DATE & TIME", doc.page.width / 2 + 15, startY + 10);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text(`${startDate} WIB`, doc.page.width / 2 + 15, startY + 22);

      startY += 70;

      // 3. DRIVER & VEHICLE INFO
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(isCoach ? "1. AUTHORIZED COACH DRIVER & FLEET" : "1. AUTHORIZED DRIVER & VEHICLE", 40, startY);

      doc.fillColor(bgWhite)
        .strokeColor(borderLine)
        .rect(40, startY + 15, 515, 55)
        .stroke();
      doc.moveTo(297.5, startY + 15)
        .lineTo(297.5, startY + 70)
        .strokeColor(borderLine)
        .stroke();

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text("DRIVER NAME", 55, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text(String(driverName || "Driver"), 55, startY + 38, { width: 225 });

      const brand = job.vehicleBrand || job.vehicle?.brand || (isCoach ? "Company Coach" : "Rental Truck");
      const model = job.vehicleModel || job.vehicle?.model || (isCoach ? "Bus" : "Quick Job");
      const fleetTag = job.fleetNumber ? ` (${job.fleetNumber})` : "";
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "ASSIGNED COACH" : "ASSIGNED VEHICLE", 312, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text(`${brand} - ${model}${fleetTag}`, 312, startY + 38, { width: 230 });

      startY += 95;

      // 4. ROUTING PLAN
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(isCoach ? "2. ROUTE & TERMINAL SCHEDULE" : "2. ROUTING DIRECTIVE", 40, startY);
      doc.fillColor(bgWhite)
        .strokeColor(borderLine)
        .rect(40, startY + 15, 515, 65)
        .stroke();
      doc.moveTo(297.5, startY + 15)
        .lineTo(297.5, startY + 80)
        .strokeColor(borderLine)
        .stroke();

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "DEPARTURE TERMINAL (FROM)" : "PICKUP LOCATION (FROM)", 55, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(12)
        .text(job.sourceCompany || job.source_company_name || "N/A", 55, startY + 40, { width: 230 });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(10)
        .text(job.sourceCity || job.source_city_name || "N/A", 55, startY + 56, { width: 230 });

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "FINAL DESTINATION (TO)" : "DELIVERY DESTINATION (TO)", 312, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(12)
        .text(job.destinationCompany || job.destination_company_name || "N/A", 312, startY + 40, { width: 230 });
      doc.fillColor(textGray)
        .font("GoogleSans")
        .fontSize(10)
        .text(job.destinationCity || job.destination_city_name || "N/A", 312, startY + 56, { width: 230 });

      startY += 105;

      // 5. CARGO / PASSENGER MANIFEST
      const stops = Array.isArray(job.stops) ? job.stops : [];
      const totalPax = Number(job.totalPassengers || 0) || calcTotalPassengers(stops);
      const stopsCount = stops.length;

      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(isCoach ? "3. PASSENGER & TRANSIT MANIFEST" : "3. CARGO MANIFEST", 40, startY);
      doc.fillColor(bgWhite)
        .strokeColor(borderLine)
        .rect(40, startY + 15, 515, 60)
        .stroke();

      doc.moveTo(211, startY + 15)
        .lineTo(211, startY + 75)
        .strokeColor(borderLine)
        .stroke();
      doc.moveTo(383, startY + 15)
        .lineTo(383, startY + 75)
        .strokeColor(borderLine)
        .stroke();

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "SERVICE TYPE" : "CARGO DESCRIPTION", 55, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(11)
        .text(
          isCoach ? job.marketType || "Bus Company Job" : job.cargoName || job.cargo_name || "N/A",
          55,
          startY + 40,
          { width: 145 }
        );

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text(isCoach ? "STOPS / PASSENGERS" : "GROSS WEIGHT", 226, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans")
        .fontSize(11)
        .text(
          isCoach
            ? `${stopsCount} Stops${totalPax > 0 ? ` (${totalPax} Pax)` : ""}`
            : `${job.cargoMass ?? job.cargo_mass_t ?? 0} Tons`,
          226,
          startY + 40,
          { width: 145 }
        );

      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text("PLANNED DISTANCE", 398, startY + 25);
      doc.fillColor(textBlack)
        .font("GoogleSans")
        .fontSize(11)
        .text(`${job.plannedDistanceKm ?? job.planned_distance_km ?? 0} Km`, 398, startY + 40, {
          width: 145,
        });

      startY += 95;

      // Extra stops strip for Coaches when stops are present
      if (isCoach && stopsCount > 0) {
        const stopNames = stops.map((s) => s.name).filter(Boolean).join(" → ");
        doc.fillColor(boxBg)
          .strokeColor(borderLine)
          .rect(40, startY, 515, 34)
          .fillAndStroke();
        doc.fillColor(textGray)
          .font("GoogleSans-Bold")
          .fontSize(7)
          .text("SCHEDULED STOPS", 55, startY + 6);
        doc.fillColor(textBlack)
          .font("GoogleSans")
          .fontSize(9)
          .text(stopNames.slice(0, 110) || "-", 55, startY + 17, { width: 485 });
        startY += 50;
      }

      // 6. DISPATCH INSTRUCTIONS & RULES
      doc.fillColor(accentColor)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(
          isCoach
            ? "4. PASSENGER SERVICE & SAFETY PROTOCOLS"
            : "4. DISPATCH INSTRUCTIONS & SAFETY PROTOCOLS",
          40,
          startY
        );
      doc.fillColor(boxBg)
        .strokeColor(borderLine)
        .rect(40, startY + 15, 515, 110)
        .fillAndStroke();

      let ruleY = startY + 30;
      doc.fillColor(textBlack)
        .font("GoogleSans-Bold")
        .fontSize(9)
        .text(
          isCoach
            ? "Dengan menerima Passenger Manifest ini, Pengemudi Bus wajib mematuhi aturan berikut:"
            : "Dengan menerima Surat Jalan ini, Pengemudi diwajibkan untuk mematuhi aturan berikut:",
          55,
          ruleY
        );

      doc.font("GoogleSans").fontSize(9);
      ruleY += 20;
      const rules = isCoach
        ? [
            "1. Mematuhi batas kecepatan bus (maks. 110 km/h untuk Real Miles) dan rambu lalu lintas.",
            "2. Menjaga kenyamanan dan kepuasan penumpang dengan pengereman serta tikungan yang halus.",
            "3. Tiba tepat waktu di setiap terminal pemberhentian sesuai jadwal rute perjalanan.",
            "4. Segala bentuk denda lalu lintas atau kerusakan bus akan dipotong dari pendapatan job ini.",
          ]
        : [
            "1. Mematuhi batas kecepatan dan rambu lalu lintas yang berlaku di setiap rute negara.",
            "2. Menjaga kondisi kargo dan kendaraan agar terhindar dari kerusakan (Target Damage: 0%).",
            "3. Mengutamakan keselamatan berkendara (Safety First) selama beroperasi di bawah Nismara.",
            "4. Segala bentuk denda lalu lintas atau biaya kerusakan akan dipotong dari hasil pendapatan job ini.",
          ];

      rules.forEach((rule) => {
        doc.text(rule, 55, ruleY, { width: 480 });
        ruleY += 15;
      });

      startY += 155;
      if (startY > 710) startY = 710;

      // 7. SIGNATURE AUTHORIZATION
      doc.moveTo(40, startY + 50)
        .lineTo(180, startY + 50)
        .strokeColor(borderLine)
        .stroke();
      doc.fillColor(textBlack)
        .font("Handwriting")
        .fontSize(26)
        .text("Natasya", 40, startY - 20, { width: 140, align: "center" });
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text("AUTHORIZED DISPATCHER", 40, startY + 55, { width: 140, align: "center" });

      doc.moveTo(415, startY + 50)
        .lineTo(555, startY + 50)
        .strokeColor(borderLine)
        .stroke();
      const sigFontSize = driverName.length > 15 ? 16 : driverName.length > 10 ? 20 : 24;
      doc.fillColor(textBlack)
        .font("Handwriting")
        .fontSize(sigFontSize)
        .text(String(driverName || "Driver"), 415, startY - 20, { width: 140, align: "center" });
      doc.fillColor(textGray)
        .font("GoogleSans-Bold")
        .fontSize(7)
        .text("DRIVER ACKNOWLEDGEMENT", 415, startY + 55, { width: 140, align: "center" });

      doc.end();
    } catch (err) {
      reject(err);
    }
  });

  return { buffer, filename, documentTitle };
}
