import { BBOX } from "../scripts/lib/city.mjs";

// A bounded AISStream subscription for a serverless request. Normalise position
// reports to the same units as the authorized GeoJSON input. Never cache or
// forward the raw stream, credentials or other metadata.
export function positionFeature(packet) {
  const meta = packet?.MetaData;
  const report = packet?.Message?.[packet.MessageType];
  if (!meta || !report || report.Valid === false) return null;
  const instant = String(meta.time_utc ?? "").replace(
    /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(\.\d+)? \+0000 UTC$/,
    "$1T$2$3Z",
  );
  if (!Number.isFinite(Date.parse(instant))) return null;
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [report.Longitude, report.Latitude] },
    properties: {
      mmsi: meta.MMSI,
      name: meta.ShipName?.trim(),
      timestamp: instant,
      cog: report.Cog,
      sog: report.Sog,
    },
  };
}

export function sampleAis(key, Socket = globalThis.WebSocket) {
  return new Promise((resolve, reject) => {
    const socket = new Socket("wss://stream.aisstream.io/v0/stream");
    const features = new Map();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      if (features.size) resolve({ type: "FeatureCollection", features: [...features.values()] });
      else reject(Error("No current AIS reports"));
    };
    const timer = setTimeout(finish, 5500);
    socket.onopen = () =>
      socket.send(
        JSON.stringify({
          APIKey: key,
          BoundingBoxes: [
            [
              [BBOX.s, BBOX.w],
              [BBOX.n, BBOX.e],
            ],
          ],
          FilterMessageTypes: [
            "PositionReport",
            "StandardClassBPositionReport",
            "ExtendedClassBPositionReport",
          ],
        }),
      );
    socket.onerror = socket.onclose = finish;
    socket.onmessage = (event) => {
      if (done || typeof event.data !== "string" || event.data.length > 16384) return;
      try {
        const packet = JSON.parse(event.data);
        if (packet.error) {
          finish();
          return;
        }
        const feature = positionFeature(packet);
        if (feature) features.set(feature.properties.mmsi, feature);
        if (features.size >= 500) finish();
      } catch {
        /* Skip malformed packets independently. */
      }
    };
  });
}
