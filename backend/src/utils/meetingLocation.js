// Where a meeting happens (migration 051): online (a link), in person (a
// place), or hybrid (both). One place for the rules so creating, editing and
// every list agree. Without migration 051 the app keeps working exactly as
// before: online meetings only.

const LOCATION_TYPES = ["online", "in_person", "hybrid"];
const PLATFORMS = ["zoom", "teams", "meet", "other"];

let cached = null;
/** True once migration 051 is applied (checked once per process). */
async function hasLocationColumns(db) {
  if (cached !== null) return cached;
  const { rows } = await db.query(
    "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meetings' AND COLUMN_NAME = 'location_type'"
  );
  cached = Number(rows[0].n) > 0;
  return cached;
}

/** True for a real, absolute http(s) URL (a bare word would render as a broken relative "Join" link). */
function isValidMeetingUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

class MeetingInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const text = (v, max) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s.length > max) throw new MeetingInputError(`Must be at most ${max} characters`);
  return s || null;
};

/**
 * Validates where a meeting happens. `body` is the request; `existing` (for
 * an edit) supplies every field the request leaves out. Returns the columns
 * to store: { locationType, platform, meetingUrl, locationName,
 * locationAddress, locationDetails }.
 */
function readMeetingLocation(body, existing = null, { columns = true } = {}) {
  const pick = (key, col) => (body[key] !== undefined ? body[key] : existing ? existing[col] : undefined);
  const locationType = pick("locationType", "location_type") || "online";
  if (!LOCATION_TYPES.includes(locationType)) throw new MeetingInputError("locationType must be online, in_person or hybrid");
  if (!columns && locationType !== "online") {
    throw new MeetingInputError("In-person meetings need a site update (migration 051). Please try again later.", 503);
  }
  const needsLink = locationType !== "in_person";
  const needsPlace = locationType !== "online";

  let platform = pick("platform", "platform");
  let meetingUrl = text(pick("meetingUrl", "meeting_url"), 2048);
  if (needsLink) {
    if (!meetingUrl) throw new MeetingInputError("Add the meeting link (Zoom, Teams, Meet...)");
    if (!isValidMeetingUrl(meetingUrl)) throw new MeetingInputError("meetingUrl must be a valid http:// or https:// link");
    if (!PLATFORMS.includes(platform)) throw new MeetingInputError("platform must be one of: zoom, teams, meet, other");
  } else {
    platform = null;
    meetingUrl = null;
  }

  let locationName = text(pick("locationName", "location_name"), 255);
  let locationAddress = text(pick("locationAddress", "location_address"), 500);
  let locationDetails = text(pick("locationDetails", "location_details"), 500);
  if (needsPlace) {
    if (!locationName && !locationAddress) throw new MeetingInputError("Add where the meeting takes place (a place name or an address)");
  } else {
    locationName = null;
    locationAddress = null;
    locationDetails = null;
  }
  return { locationType, platform, meetingUrl, locationName, locationAddress, locationDetails };
}

/** The location fields of a meetings row, for an API response. */
function locationOf(row) {
  return {
    locationType: row.location_type || "online",
    locationName: row.location_name || null,
    locationAddress: row.location_address || null,
    locationDetails: row.location_details || null,
  };
}

/** One line for emails / notifications: "Zoom", "Reframe Center, Beirut", "Zoom + Reframe Center". */
function locationLine(loc, platformLabel) {
  const place = [loc.locationName, loc.locationAddress].filter(Boolean).join(", ");
  if (loc.locationType === "in_person") return place;
  if (loc.locationType === "hybrid") return `${platformLabel} or in person: ${place}`;
  return platformLabel;
}

module.exports = {
  LOCATION_TYPES, PLATFORMS, hasLocationColumns, isValidMeetingUrl, readMeetingLocation, locationOf, locationLine, MeetingInputError,
  resetLocationColumns: () => { cached = null; },
};
