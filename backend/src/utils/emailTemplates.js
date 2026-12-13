// Professional email copy for the internal training system's automated
// notifications. Every function here is pure (no DB/network access) --
// it just turns { recipientName, ...eventData } into { subject, text, html }.
// notifications.js resolves who the recipient is and calls these; this
// file only knows how to word an email.

function formatDate(value) {
  if (!value) return "Not specified";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

function wrap(recipientName, bodyLines, signOff = "Training System") {
  const text = [`Hello ${recipientName},`, "", ...bodyLines, "", "Please log in to your account to view the details.", "", "Regards,", signOff].join("\n");

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#16211F;line-height:1.6;max-width:520px;">
      <p>Hello ${escapeHtml(recipientName)},</p>
      ${bodyLines.map((line) => `<p style="margin:0 0 8px;">${line}</p>`).join("\n")}
      <p style="margin-top:16px;">Please log in to your account to view the details.</p>
      <p style="margin-top:24px;color:#5D6C6A;">Regards,<br>${escapeHtml(signOff)}</p>
    </div>
  `.trim();

  return { text, html };
}

function escapeHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function field(label, value) {
  return `<strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}`;
}

const TEMPLATES = {
  // Admin-requested delivery check (routes/emailDiagnostics.js). Goes only to
  // the address the admin typed, never to a trainee.
  smtpTest({ recipientName, requestedBy, requestedAt }) {
    const subject = "Reframe MHS: email delivery test";
    const { text, html } = wrap(recipientName, [
      "This is a test message requested from the Reframe MHS admin dashboard to confirm that email delivery works.",
      field("Requested by", requestedBy || "an administrator"),
      field("Requested at", requestedAt || ""),
      "No action is needed.",
    ]);
    return { subject, text, html };
  },
  newAssignment({ recipientName, assignmentTitle, trainerName, dueDate }) {
    const { text, html } = wrap(recipientName, [
      "A new assignment has been added to your training account.",
      "",
      field("Assignment", assignmentTitle),
      field("Created by", trainerName),
      field("Due date", formatDate(dueDate)),
    ]);
    return { subject: "New Assignment Added", text, html };
  },

  // Sent to every recipient when the creator edits an assignment (title,
  // instructions, deadline, grading or files). `changes` is a list of plain
  // sentences ("Deadline: January 9, 2027 → January 15, 2027"), escaped here.
  assignmentUpdated({ recipientName, assignmentTitle, previousTitle, trainerName, dueDate, changes }) {
    const list = Array.isArray(changes) ? changes.filter(Boolean) : [];
    const lines = [
      "An assignment on your training account has been updated.",
      "",
      field("Assignment", assignmentTitle),
    ];
    if (previousTitle && previousTitle !== assignmentTitle) lines.push(field("Previously", previousTitle));
    lines.push(field("Updated by", trainerName || "Your trainer"));
    lines.push(field("Due date", formatDate(dueDate)));
    if (list.length) lines.push("", "<strong>What changed:</strong>", ...list.map((c) => `&bull; ${escapeHtml(c)}`));
    const { text, html } = wrap(recipientName, lines);
    // The plain-text part: the same lines without HTML.
    const plain = text.replace(/<[^>]+>/g, "").replace(/&bull;/g, "•").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
    return { subject: `Assignment Updated: ${assignmentTitle}`, text: plain, html };
  },

  newMeeting({ recipientName, meetingTitle, trainerName, platform, where, scheduledAt }) {
    const { text, html } = wrap(recipientName, [
      "A new meeting has been scheduled on your training account.",
      "",
      field("Meeting", meetingTitle),
      field("Scheduled by", trainerName),
      // "where" (051): the platform for online meetings, the place for in-person ones.
      where ? field("Where", where) : field("Platform", platform),
      field("Date & time", scheduledAt ? new Date(scheduledAt).toLocaleString("en-US") : "Not specified"),
    ]);
    return { subject: "New Meeting Scheduled", text, html };
  },

  newSession({ recipientName, sessionTitle, trainerName, sessionType, date }) {
    const { text, html } = wrap(recipientName, [
      "A new session has been logged on your training account.",
      "",
      field("Session", sessionTitle || (sessionType === "training" ? "Training session" : "Supervision session")),
      field("Scheduled by", trainerName),
      field("Date", formatDate(date)),
    ]);
    return { subject: "New Session Scheduled", text, html };
  },

  newMaterial({ recipientName, materialTitle, trainerName }) {
    const { text, html } = wrap(recipientName, [
      "New training material has been shared with you.",
      "",
      field("Material", materialTitle),
      field("Shared by", trainerName),
    ]);
    return { subject: "New Training Material Added", text, html };
  },

  newCalendarNote({ recipientName, noteTitle, trainerName, noteDate }) {
    const { text, html } = wrap(recipientName, [
      "A new note has been added to your Calendar.",
      "",
      field("Note", noteTitle),
      field("Added by", trainerName),
      field("Date", formatDate(noteDate)),
    ]);
    return { subject: "New Calendar Note", text, html };
  },

  newAnnouncement({ recipientName, announcementTitle, announcementContent, trainerName }) {
    const lines = [
      "A new announcement has been posted to your training account.",
      "",
      field("Title", announcementTitle),
      field("Posted by", trainerName),
    ];
    if (announcementContent) lines.push("", escapeHtml(announcementContent));
    const { text, html } = wrap(recipientName, lines);
    return { subject: "New Announcement", text, html };
  },

  assignmentSubmitted({ recipientName, assignmentTitle, traineeName }) {
    const { text, html } = wrap(recipientName, [
      "A trainee has submitted an assignment for your review.",
      "",
      field("Assignment", assignmentTitle),
      field("Submitted by", traineeName),
    ]);
    return { subject: "Assignment Submitted", text, html };
  },

  assignmentGraded({ recipientName, assignmentTitle, score, maxScore, feedback }) {
    // maxScore 0 = an assignment without a grade: it is "reviewed", not scored.
    const ungraded = maxScore != null && Number(maxScore) === 0;
    const lines = [
      ungraded ? "Your assignment has been reviewed." : "Your assignment has been graded.",
      "",
      field("Assignment", assignmentTitle),
    ];
    if (!ungraded) lines.push(field("Score", score != null ? (maxScore ? `${score} / ${maxScore}` : score) : "Not scored"));
    if (feedback) lines.push(field("Feedback", feedback));
    const { text, html } = wrap(recipientName, lines);
    return { subject: ungraded ? "Assignment Reviewed" : "Assignment Graded", text, html };
  },

  assignmentReturned({ recipientName, assignmentTitle, feedback }) {
    const { text, html } = wrap(recipientName, [
      "Your assignment was reviewed and sent back for editing.",
      "",
      field("Assignment", assignmentTitle),
      field("Requested changes", feedback),
    ]);
    return { subject: "Changes Requested on Your Assignment", text, html };
  },

  // Deliberately does NOT use wrap() -- its "log in to view details" footer
  // doesn't apply to a pre-authentication email, and a reset code needs to
  // stand out visually rather than read like a routine activity notice.
  // Sent to the NEW address only (utils/emailChange.js); the change waits
  // for this link to be opened.
  emailChangeConfirm({ recipientName, link, expiresInMinutes }) {
    const subject = "Reframe MHS: confirm your new email address";
    const text = [
      `Hello ${recipientName},`,
      "",
      "You asked to use this address as the email on your Reframe MHS account.",
      "Open this link to confirm it:",
      link,
      "",
      `The link expires in ${expiresInMinutes} minutes and works once.`,
      "",
      "If you didn't ask for this, ignore this email -- nothing changes on any account.",
      "",
      "Regards,",
      "Training System",
    ].join("\n");
    const safeLink = escapeHtml(link).replace(/"/g, "&quot;");
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#16211F;line-height:1.6;max-width:480px;">
        <p>Hello ${escapeHtml(recipientName)},</p>
        <p style="margin:0 0 8px;">You asked to use this address as the email on your Reframe MHS account.</p>
        <p style="margin:20px 0;text-align:center;">
          <a href="${safeLink}" style="display:inline-block;background:#1D7A4C;color:#ffffff;font-weight:700;text-decoration:none;padding:12px 26px;border-radius:10px;">Confirm my new email</a>
        </p>
        <p style="margin:0 0 8px;color:#5D6C6A;">The link expires in ${Number(expiresInMinutes)} minutes and works once.</p>
        <p style="margin:16px 0 0;color:#5D6C6A;">If you didn't ask for this, ignore this email -- nothing changes on any account.</p>
        <p style="margin-top:24px;color:#5D6C6A;">Regards,<br>Training System</p>
      </div>
    `.trim();
    return { subject, text, html };
  },
  // Sent to the OLD address once a change is confirmed.
  emailChangedNotice({ recipientName, newEmail }) {
    const subject = "Reframe MHS: the email on your account was changed";
    const lines = [
      "The email address on your Reframe MHS account was just changed.",
      field("New email", newEmail),
      "If you made this change, no action is needed. If you didn't, contact your administrator right away.",
    ];
    const text = [`Hello ${recipientName},`, "", "The email address on your Reframe MHS account was just changed.", `New email: ${newEmail}`, "", "If you made this change, no action is needed. If you didn't, contact your administrator right away.", "", "Regards,", "Training System"].join("\n");
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#16211F;line-height:1.6;max-width:480px;">
        <p>Hello ${escapeHtml(recipientName)},</p>
        ${lines.map((l) => `<p style="margin:0 0 8px;">${l === lines[0] || l === lines[2] ? escapeHtml(l) : l}</p>`).join("\n")}
        <p style="margin-top:24px;color:#5D6C6A;">Regards,<br>Training System</p>
      </div>
    `.trim();
    return { subject, text, html };
  },
  passwordReset({ recipientName, code, expiresInMinutes }) {
    const text = [
      `Hello ${recipientName},`,
      "",
      "We received a request to reset your password.",
      "",
      `Your verification code is: ${code}`,
      "",
      `This code expires in ${expiresInMinutes} minutes.`,
      "",
      "If you did not request this password reset, you can safely ignore this email -- your password will not be changed.",
      "",
      "Regards,",
      "Training System",
    ].join("\n");

    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#16211F;line-height:1.6;max-width:480px;">
        <p>Hello ${escapeHtml(recipientName)},</p>
        <p style="margin:0 0 8px;">We received a request to reset your password.</p>
        <p style="margin:20px 0;text-align:center;">
          <span style="display:inline-block;background:#E4F5EA;color:#1D7A4C;font-size:28px;font-weight:700;letter-spacing:4px;padding:14px 28px;border-radius:12px;">${escapeHtml(code)}</span>
        </p>
        <p style="margin:0 0 8px;color:#5D6C6A;">This code expires in ${expiresInMinutes} minutes.</p>
        <p style="margin:16px 0 0;color:#5D6C6A;">If you did not request this password reset, you can safely ignore this email -- your password will not be changed.</p>
        <p style="margin-top:24px;color:#5D6C6A;">Regards,<br>Training System</p>
      </div>
    `.trim();

    return { subject: "Your Password Reset Code", text, html };
  },

  // Also bespoke, not wrap() -- this isn't a notice to an existing app user
  // about their account, it's an internal alert to Reframe staff about a
  // new public website submission, so there's no "log in to view" footer
  // and no recipientName. All five fields are public-form input from an
  // anonymous visitor, so every one of them goes through field()/escapeHtml
  // before reaching the HTML body.
  eventRegistration({ eventTitle, firstName, lastName, email, phone, location }) {
    const fullName = `${firstName} ${lastName}`.trim();
    const text = [
      "A new event registration was submitted on the website.",
      "",
      `Event: ${eventTitle}`,
      `Name: ${fullName}`,
      `Email: ${email}`,
      `Phone: ${phone}`,
      `Location: ${location}`,
    ].join("\n");

    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#16211F;line-height:1.6;max-width:480px;">
        <p style="margin:0 0 12px;">A new event registration was submitted on the website.</p>
        <p style="margin:0 0 6px;">${field("Event", eventTitle)}</p>
        <p style="margin:0 0 6px;">${field("Name", fullName)}</p>
        <p style="margin:0 0 6px;">${field("Email", email)}</p>
        <p style="margin:0 0 6px;">${field("Phone", phone)}</p>
        <p style="margin:0 0 6px;">${field("Location", location)}</p>
      </div>
    `.trim();

    return { subject: `New Event Registration: ${eventTitle}`, text, html };
  },
};

/** Returns { subject, text, html } for a known template name, or null if unknown (never throws -- an unrecognized template must not break the caller). */
function renderEmailTemplate(name, data) {
  const fn = TEMPLATES[name];
  if (!fn) {
    console.error(`[emailTemplates] Unknown template "${name}" -- email not sent.`);
    return null;
  }
  return fn(data || {});
}

module.exports = { renderEmailTemplate };
