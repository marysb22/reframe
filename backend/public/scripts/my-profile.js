// My Profile -- one shared page for every role's own profile (ToT and
// trainee; the Master Trainer page reuses it next). The role only changes
// WHICH information is shown and what may be edited (see CARDS), never the
// design. Self-contained: styles are injected once and scoped under .mp,
// colours come from the dashboard's own CSS variables (so it matches the
// rest of the app) with dark values under html[data-theme="dark"].
//
//   MyProfile.mount(rootEl, { role: "tot", api, uploads, token, tokenQ, onChange })
//
// What it talks to (all the caller's OWN profile, never an id from here):
//   GET/PUT /profile/me, POST/DELETE /profile/photo, POST/DELETE /profile/cv,
//   POST /profile/email-change (current password + link to the new address).
// Training Information is read-only here: the Master Trainer / Admin set it.
//
// Language: EN / AR switch inside the page, remembered in the same
// localStorage key the public site uses ("preferredLanguage"); Arabic turns
// the page RTL and uses Noto Sans Arabic like the public site.

(function () {
  "use strict";

  // ---------------------------------------------------------------- i18n --
  const T = {
    en: {
      pageTitle: "My Profile",
      edit: "Edit profile",
      save: "Save changes",
      saving: "Saving…",
      cancel: "Cancel",
      roleTot: "Trainer (ToT)",
      roleMt: "Master Trainer",
      roleTrainee: "Trainee",
      noGroup: "No group",
      memberId: "ID",
      copy: "Copy ID",
      copied: "ID copied",
      accountActive: "Active account",
      accountSuspended: "Suspended",
      completeness: "Profile {n}% complete",
      completeAll: "Your profile is complete",
      add: "Add",
      missing_photo: "photo",
      missing_phone: "phone",
      missing_email: "email",
      missing_specialization: "specialization",
      missing_bio: "professional summary",
      missing_cv: "CV",
      personal: "Personal information",
      personalHint: "Shown to your Master Trainer, your Group and the administration.",
      fullName: "Full name",
      phone: "Phone",
      email: "Email",
      specialization: "Specialization",
      bio: "Professional summary",
      bioHint: "A short professional bio, shown on your CV in the Admin console.",
      notSet: "Not added yet",
      changeEmail: "Change email",
      addEmail: "Add email",
      pendingEmail: "Waiting for confirmation: {email}. Open the link we sent there (valid for {min} minutes).",
      training: "Training",
      trainingManaged: "Set by your Master Trainer",
      trainingEmpty: "Your training dates haven't been set yet. Your Master Trainer or the administration will add them.",
      startDate: "Start date",
      duration: "Duration",
      years: "{n} years",
      year1: "1 year",
      endDate: "Expected end",
      status: "Status",
      st_scheduled: "Starts {date}",
      st_active: "In training · Year {y} of {n}",
      st_completed: "Completed",
      progress: "{n}% of the program",
      yearN: "Year {n}",
      documents: "Documents",
      cv: "CV / Resume",
      cvMeta: "PDF · {size} · Updated {date}",
      cvMetaNoInfo: "PDF",
      view: "View",
      replace: "Replace",
      remove: "Remove",
      uploadCv: "Upload your CV",
      uploadCvHint: "PDF, up to 10 MB. Drag it here or choose a file.",
      chooseFile: "Choose file",
      uploading: "Uploading… {n}%",
      photo: "Profile photo",
      changePhoto: "Change photo",
      uploadPhoto: "Upload new photo",
      removePhoto: "Remove photo",
      photoHint: "JPG, PNG, WEBP or GIF, up to 5 MB.",
      confirmRemovePhotoTitle: "Remove your photo?",
      confirmRemovePhotoBody: "A default icon will be shown instead, everywhere in the system.",
      confirmRemoveCvTitle: "Remove your CV?",
      confirmRemoveCvBody: "Your Master Trainer and the administration will no longer see it. You can upload a new one at any time.",
      emailDialogTitle: "Change your email",
      emailDialogBody: "We'll send a confirmation link to the new address. Your email changes only after you open it. Password reset codes go to this address.",
      newEmail: "New email address",
      currentEmail: "Current email",
      currentPassword: "Current password",
      sendLink: "Send confirmation link",
      sending: "Sending…",
      close: "Close",
      saved: "Your profile has been saved.",
      photoUpdated: "Your photo has been updated.",
      photoRemoved: "Your photo has been removed.",
      cvUpdated: "Your CV has been uploaded.",
      cvRemoved: "Your CV has been removed.",
      linkSent: "Confirmation link sent to {email}.",
      unsaved: "You have unsaved changes.",
      e_required: "This field is required.",
      e_long: "Must be {n} characters or fewer.",
      e_phone: "Enter a valid phone number (digits, spaces, + - ( ) only).",
      e_email: "Enter a valid email address.",
      e_password: "Enter your current password.",
      e_photoType: "Choose a JPG, PNG, WEBP or GIF image.",
      e_photoSize: "The photo must be 5 MB or smaller.",
      e_cvType: "The CV must be a PDF file.",
      e_cvSize: "The CV must be 10 MB or smaller.",
      e_network: "Connection problem. Please try again.",
      e_generic: "Something went wrong. Please try again.",
      chars: "{n} / {max}",
      loading: "Loading your profile…",
      loadFailed: "Your profile couldn't be loaded.",
      retry: "Try again",
      langSwitch: "عربي",
      langLabel: "Switch to Arabic",
      // trainee
      personalHintTrainee: "Shown to your trainers and the administration.",
      sex: "Sex",
      dob: "Date of birth",
      marital: "Marital status",
      address: "Address",
      notSpecified: "Not specified",
      g_Female: "Female", g_Male: "Male", g_Other: "Other",
      m_Single: "Single", m_Married: "Married", m_Divorced: "Divorced", m_Widowed: "Widowed",
      education: "Education & background",
      educationHint: "Your highest qualification so far.",
      degree: "Highest degree",
      degreePh: "e.g. Bachelor's in Psychology",
      institution: "Institution",
      health: "Health & emergency",
      healthHint: "Only you, your assigned trainers and the administration can see this.",
      private: "Private",
      emName: "Emergency contact name",
      emRel: "Relationship",
      emRelPh: "e.g. Mother, Spouse",
      emPhone: "Emergency phone",
      emPhone2: "Alternate phone",
      medical: "Medical conditions",
      medicalHint: "Anything your trainers should know in an emergency. Optional.",
      emMissing: "An emergency contact is required. Please add a name, relationship and phone number.",
      addEmergency: "Add emergency contact",
      missing_dateOfBirth: "date of birth",
      missing_address: "address",
      missing_highestDegree: "education",
      missing_emergencyContactName: "emergency contact",
      confirmRemoveCvBodyTrainee: "Your trainers and the administration will no longer see it. You can upload a new one at any time.",
      editSection: "Edit",
      e_date: "Enter a real date in the past.",
    },
    ar: {
      pageTitle: "ملفي الشخصي",
      edit: "تعديل الملف",
      save: "حفظ التغييرات",
      saving: "جارٍ الحفظ…",
      cancel: "إلغاء",
      roleTot: "مدرّب (ToT)",
      roleMt: "مدرّب رئيسي",
      roleTrainee: "متدرّب",
      noGroup: "بدون مجموعة",
      memberId: "الرقم",
      copy: "نسخ الرقم",
      copied: "تم نسخ الرقم",
      accountActive: "حساب فعّال",
      accountSuspended: "موقوف",
      completeness: "اكتمال الملف {n}%",
      completeAll: "ملفك مكتمل",
      add: "أضف",
      missing_photo: "صورة",
      missing_phone: "رقم الهاتف",
      missing_email: "البريد",
      missing_specialization: "التخصص",
      missing_bio: "النبذة المهنية",
      missing_cv: "السيرة الذاتية",
      personal: "المعلومات الشخصية",
      personalHint: "تظهر للمدرّب الرئيسي ولمجموعتك وللإدارة.",
      fullName: "الاسم الكامل",
      phone: "الهاتف",
      email: "البريد الإلكتروني",
      specialization: "التخصص",
      bio: "النبذة المهنية",
      bioHint: "نبذة مهنية قصيرة تظهر في سيرتك الذاتية لدى الإدارة.",
      notSet: "لم تُضف بعد",
      changeEmail: "تغيير البريد",
      addEmail: "إضافة بريد",
      pendingEmail: "بانتظار التأكيد: {email}. افتح الرابط الذي أرسلناه إليه (صالح لمدة {min} دقيقة).",
      training: "التدريب",
      trainingManaged: "يحدّده المدرّب الرئيسي",
      trainingEmpty: "لم تُحدَّد تواريخ تدريبك بعد. سيضيفها المدرّب الرئيسي أو الإدارة.",
      startDate: "تاريخ البدء",
      duration: "المدة",
      years: "{n} سنوات",
      year1: "سنة واحدة",
      year2: "سنتان",
      endDate: "تاريخ الانتهاء المتوقع",
      status: "الحالة",
      st_scheduled: "يبدأ في {date}",
      st_active: "قيد التدريب · السنة {y} من {n}",
      st_completed: "مكتمل",
      progress: "{n}% من البرنامج",
      yearN: "السنة {n}",
      documents: "المستندات",
      cv: "السيرة الذاتية",
      cvMeta: "PDF · {size} · آخر تحديث {date}",
      cvMetaNoInfo: "PDF",
      view: "عرض",
      replace: "استبدال",
      remove: "حذف",
      uploadCv: "ارفع سيرتك الذاتية",
      uploadCvHint: "ملف PDF حتى 10 ميغابايت. اسحبه إلى هنا أو اختر ملفاً.",
      chooseFile: "اختيار ملف",
      uploading: "جارٍ الرفع… {n}%",
      photo: "الصورة الشخصية",
      changePhoto: "تغيير الصورة",
      uploadPhoto: "رفع صورة جديدة",
      removePhoto: "حذف الصورة",
      photoHint: "JPG أو PNG أو WEBP أو GIF حتى 5 ميغابايت.",
      confirmRemovePhotoTitle: "حذف صورتك؟",
      confirmRemovePhotoBody: "ستظهر أيقونة افتراضية بدلاً منها في كل أنحاء النظام.",
      confirmRemoveCvTitle: "حذف سيرتك الذاتية؟",
      confirmRemoveCvBody: "لن يتمكّن المدرّب الرئيسي والإدارة من رؤيتها. يمكنك رفع واحدة جديدة في أي وقت.",
      emailDialogTitle: "تغيير البريد الإلكتروني",
      emailDialogBody: "سنرسل رابط تأكيد إلى البريد الجديد، ولن يتغيّر بريدك إلا بعد فتحه. رموز استعادة كلمة المرور تُرسل إلى هذا البريد.",
      newEmail: "البريد الجديد",
      currentEmail: "البريد الحالي",
      currentPassword: "كلمة المرور الحالية",
      sendLink: "إرسال رابط التأكيد",
      sending: "جارٍ الإرسال…",
      close: "إغلاق",
      saved: "تم حفظ ملفك الشخصي.",
      photoUpdated: "تم تحديث صورتك.",
      photoRemoved: "تم حذف صورتك.",
      cvUpdated: "تم رفع سيرتك الذاتية.",
      cvRemoved: "تم حذف سيرتك الذاتية.",
      linkSent: "تم إرسال رابط التأكيد إلى {email}.",
      unsaved: "لديك تغييرات غير محفوظة.",
      e_required: "هذا الحقل مطلوب.",
      e_long: "يجب ألا يتجاوز {n} حرفاً.",
      e_phone: "أدخل رقم هاتف صحيحاً (أرقام ومسافات و+ - ( ) فقط).",
      e_email: "أدخل بريداً إلكترونياً صحيحاً.",
      e_password: "أدخل كلمة المرور الحالية.",
      e_photoType: "اختر صورة JPG أو PNG أو WEBP أو GIF.",
      e_photoSize: "يجب ألا يتجاوز حجم الصورة 5 ميغابايت.",
      e_cvType: "يجب أن تكون السيرة الذاتية ملف PDF.",
      e_cvSize: "يجب ألا يتجاوز حجم السيرة الذاتية 10 ميغابايت.",
      e_network: "مشكلة في الاتصال. حاول مرة أخرى.",
      e_generic: "حدث خطأ. حاول مرة أخرى.",
      chars: "{n} / {max}",
      loading: "جارٍ تحميل ملفك…",
      loadFailed: "تعذّر تحميل ملفك الشخصي.",
      retry: "إعادة المحاولة",
      langSwitch: "English",
      langLabel: "التبديل إلى الإنجليزية",
      // trainee
      personalHintTrainee: "تظهر لمدرّبيك وللإدارة.",
      sex: "الجنس",
      dob: "تاريخ الميلاد",
      marital: "الحالة الاجتماعية",
      address: "العنوان",
      notSpecified: "غير محدّد",
      g_Female: "أنثى", g_Male: "ذكر", g_Other: "آخر",
      m_Single: "أعزب / عزباء", m_Married: "متزوّج/ة", m_Divorced: "مطلّق/ة", m_Widowed: "أرمل/ة",
      education: "التعليم والخلفية",
      educationHint: "أعلى مؤهّل حصلت عليه حتى الآن.",
      degree: "أعلى شهادة",
      degreePh: "مثال: بكالوريوس في علم النفس",
      institution: "المؤسسة التعليمية",
      health: "الصحة والطوارئ",
      healthHint: "لا يراها إلا أنت والمدرّبون المكلّفون بك والإدارة.",
      private: "خاص",
      emName: "اسم جهة الاتصال للطوارئ",
      emRel: "صلة القرابة",
      emRelPh: "مثال: الأم، الزوج/ة",
      emPhone: "هاتف الطوارئ",
      emPhone2: "هاتف بديل",
      medical: "الحالات الصحية",
      medicalHint: "أي معلومة يجب أن يعرفها مدرّبوك في حالة طارئة. اختياري.",
      emMissing: "جهة اتصال للطوارئ مطلوبة. أضف الاسم وصلة القرابة ورقم الهاتف.",
      addEmergency: "إضافة جهة اتصال للطوارئ",
      missing_dateOfBirth: "تاريخ الميلاد",
      missing_address: "العنوان",
      missing_highestDegree: "التعليم",
      missing_emergencyContactName: "جهة اتصال للطوارئ",
      confirmRemoveCvBodyTrainee: "لن يتمكّن مدرّبوك والإدارة من رؤيتها. يمكنك رفع واحدة جديدة في أي وقت.",
      editSection: "تعديل",
      e_date: "أدخل تاريخاً صحيحاً في الماضي.",
    },
  };

  // Server messages are English; the common ones get an Arabic version.
  const SERVER_AR = {
    "Current password is incorrect": "كلمة المرور الحالية غير صحيحة",
    "That email is already used by another account": "هذا البريد مستخدم في حساب آخر",
    "That is already your email address": "هذا هو بريدك الحالي",
    "Enter a valid email address": "أدخل بريداً إلكترونياً صحيحاً",
    "Please complete your My Profile information before saving.": "أكمل المعلومات المطلوبة في ملفك قبل الحفظ.",
    "Enter a valid phone number (digits, spaces, + - ( ) only)": "أدخل رقم هاتف صحيحاً (أرقام ومسافات و+ - ( ) فقط).",
    "Enter a valid emergency contact phone number": "أدخل رقم هاتف طوارئ صحيحاً",
    "Enter a valid alternate phone number": "أدخل رقم هاتف بديل صحيحاً",
    "Date of birth must be a valid date (YYYY-MM-DD)": "تاريخ الميلاد غير صحيح",
  };

  const LIMITS = { full_name: 255, phone: 50, specialization: 255, bio: 2000 };

  // What each role's own profile shows and may edit. Same cards, same
  // behaviour; only the fields differ. Values for the selects are stored in
  // English (as they always were) and only their labels are translated.
  const GENDERS = ["Female", "Male", "Other"];
  const MARITAL = ["Single", "Married", "Divorced", "Widowed"];
  const CARDS = {
    tot: [
      {
        id: "personal", icon: "fa-user", title: "personal", sub: "personalHint", cv: true,
        fields: [
          { k: "full_name", label: "fullName", req: true, max: 255, auto: "name" },
          { k: "phone", label: "phone", type: "tel", max: 50 },
          { k: "email", special: "email", full: true },
          { k: "specialization", label: "specialization", full: true, max: 255 },
          { k: "bio", label: "bio", type: "textarea", full: true, max: 2000, hint: "bioHint" },
        ],
      },
    ],
    trainee: [
      {
        id: "personal", icon: "fa-user", title: "personal", sub: "personalHintTrainee",
        fields: [
          { k: "full_name", label: "fullName", req: true, max: 255, auto: "name", full: true },
          { k: "gender", label: "sex", type: "select", options: GENDERS, opt: "g_" },
          { k: "dateOfBirth", label: "dob", type: "date" },
          { k: "maritalStatus", label: "marital", type: "select", options: MARITAL, opt: "m_" },
          { k: "phone", label: "phone", type: "tel", max: 50 },
          { k: "email", special: "email", full: true },
          { k: "address", label: "address", full: true, max: 1000, auto: "street-address" },
        ],
      },
      {
        id: "education", icon: "fa-book-open", title: "education", sub: "educationHint", cv: true,
        fields: [
          { k: "highestDegree", label: "degree", max: 255, ph: "degreePh" },
          { k: "institution", label: "institution", max: 255 },
        ],
      },
      {
        id: "health", icon: "fa-heart-pulse", title: "health", sub: "healthHint", private: true,
        fields: [
          { k: "emergencyContactName", label: "emName", req: true, max: 255 },
          { k: "emergencyContactRelationship", label: "emRel", req: true, max: 100, ph: "emRelPh" },
          { k: "emergencyContactPhone", label: "emPhone", req: true, type: "tel", max: 50 },
          { k: "emergencyContactPhone2", label: "emPhone2", type: "tel", max: 50 },
          { k: "medicalConditions", label: "medical", type: "textarea", full: true, max: 2000, hint: "medicalHint" },
        ],
      },
    ],
  };
  // PUT /profile/me's missingFields labels -> the field they belong to.
  const MISSING_TO_KEY = {
    "Full name": "full_name",
    "Emergency contact name": "emergencyContactName",
    "Relationship": "emergencyContactRelationship",
    "Phone number": "emergencyContactPhone",
  };
  const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
  const PHOTO_MAX = 5 * 1024 * 1024;
  const CV_MAX = 10 * 1024 * 1024;
  const LANG_KEY = "preferredLanguage";

  function esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function fmt(str, vars) {
    return String(str).replace(/\{(\w+)\}/g, (_, k) => (vars && vars[k] != null ? vars[k] : ""));
  }
  function normalizePhone(v) {
    return String(v == null ? "" : v)
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .trim();
  }
  function validPhone(v) {
    const p = normalizePhone(v);
    if (!p) return true;
    if (p.length > LIMITS.phone || !/^\+?[0-9\s().\-/]+$/.test(p)) return false;
    const digits = p.replace(/\D/g, "").length;
    return digits >= 6 && digits <= 15;
  }
  function validEmail(v) {
    const e = String(v || "").trim();
    return e.length <= 254 && /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e);
  }
  function parseDay(s) {
    if (!s) return null;
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s));
    return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  }
  function fmtSize(bytes) {
    if (bytes == null) return "";
    if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + " KB";
    return (bytes / (1024 * 1024)).toFixed(1) + " MB";
  }

  // -------------------------------------------------------------- styles --
  const CSS = `
.mp{--mp-primary:var(--primary,#2E7D78);--mp-primary-dark:var(--primary-dark,#215E5A);--mp-primary-soft:rgba(46,125,120,.10);
--mp-surface:var(--surface,#fff);--mp-surface-2:var(--surface-2,#FAFBFA);--mp-text:var(--text,#16211F);--mp-muted:var(--muted,#5D6C6A);
--mp-faint:var(--faint,#8B9997);--mp-border:var(--border,#E4E9E7);--mp-border-soft:var(--border-soft,#EEF2F1);
--mp-success:var(--success,#1D7A4C);--mp-success-bg:var(--success-bg,#E4F5EA);--mp-warning:var(--warning,#B5730F);--mp-warning-bg:var(--warning-bg,#FCF0DC);
--mp-danger:var(--danger,#B3372E);--mp-danger-bg:var(--danger-bg,#FBEAE8);--mp-info:var(--info,#2563a8);--mp-info-bg:var(--info-bg,#e8f1fb);
--mp-shadow:var(--shadow-card,0 1px 2px rgba(15,27,30,.04),0 8px 24px rgba(15,27,30,.06));--mp-pop:var(--shadow-pop,0 20px 60px rgba(15,27,30,.18));
color:var(--mp-text);font-size:14px;line-height:1.5;max-width:1180px}
html[data-theme="dark"] .mp{--mp-primary:#5FB3AC;--mp-primary-dark:#7CC5BF;--mp-primary-soft:rgba(95,179,172,.14);--mp-surface:#151E1F;--mp-surface-2:#1B2627;
--mp-text:#E6EEEC;--mp-muted:#A3B2B0;--mp-faint:#7D8D8B;--mp-border:#2A3739;--mp-border-soft:#223032;--mp-success:#5CC38E;--mp-success-bg:rgba(92,195,142,.14);
--mp-warning:#E6A84A;--mp-warning-bg:rgba(230,168,74,.14);--mp-danger:#F08A80;--mp-danger-bg:rgba(240,138,128,.14);--mp-info:#7FB2EA;--mp-info-bg:rgba(127,178,234,.14);
--mp-shadow:0 1px 2px rgba(0,0,0,.3),0 8px 24px rgba(0,0,0,.25)}
.mp[lang="ar"]{font-family:"Noto Sans Arabic","Inter",Tahoma,Arial,sans-serif}
.mp *{box-sizing:border-box}
.mp button{font-family:inherit}
.mp-card{background:var(--mp-surface);border:1px solid var(--mp-border-soft);border-radius:var(--radius-lg,22px);box-shadow:var(--mp-shadow);padding:22px 24px}
.mp-card-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:16px}
.mp-card-title{display:flex;align-items:center;gap:10px;margin:0;font-family:"Lexend","Inter",sans-serif;font-size:15.5px;font-weight:600}
.mp[lang="ar"] .mp-card-title{font-family:inherit;font-weight:700}
.mp-card-title i{color:var(--mp-primary);width:18px;text-align:center}
.mp-card-sub{margin:4px 0 0;color:var(--mp-muted);font-size:12.5px}
.mp-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;border:1px solid transparent;border-radius:10px;padding:9px 16px;font-size:13.5px;font-weight:600;cursor:pointer;transition:background .15s,border-color .15s,color .15s;white-space:nowrap;text-decoration:none;line-height:1.2}
.mp-btn:focus-visible,.mp-icon-btn:focus-visible,.mp-link:focus-visible,.mp-chip-btn:focus-visible,.mp-lang:focus-visible{outline:2px solid var(--mp-primary);outline-offset:2px}
.mp-btn.primary{background:var(--mp-primary);color:#fff}
html[data-theme="dark"] .mp-btn.primary{color:#0D1716}
.mp-btn.primary:hover{background:var(--mp-primary-dark)}
.mp-btn.secondary{background:var(--mp-surface-2);border-color:var(--mp-border);color:var(--mp-text)}
.mp-btn.secondary:hover{border-color:var(--mp-faint)}
.mp-btn.ghost{background:transparent;color:var(--mp-muted)}
.mp-btn.ghost:hover{background:var(--mp-surface-2);color:var(--mp-text)}
.mp-btn.danger{background:var(--mp-danger);color:#fff}
.mp-btn.danger-ghost{background:transparent;color:var(--mp-danger)}
.mp-btn.danger-ghost:hover{background:var(--mp-danger-bg)}
.mp-btn.sm{padding:7px 12px;font-size:12.5px;border-radius:9px}
.mp-btn[disabled]{opacity:.55;cursor:default}
.mp-link{background:none;border:0;padding:0;color:var(--mp-primary);font-weight:600;font-size:12.5px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.mp-link:hover{text-decoration:underline}
.mp-icon-btn{width:30px;height:30px;display:inline-grid;place-items:center;border-radius:8px;border:0;background:transparent;color:var(--mp-faint);cursor:pointer}
.mp-icon-btn:hover{background:var(--mp-surface-2);color:var(--mp-text)}
/* hero */
.mp-hero{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:6px 22px;align-items:center;margin-bottom:20px;padding:24px;position:relative;z-index:2}
.mp-hero::before{content:"";position:absolute;inset:0;border-radius:inherit;background:radial-gradient(120% 140% at 0% 0%,var(--mp-primary-soft),transparent 55%);pointer-events:none}
.mp[dir="rtl"] .mp-hero::before{background:radial-gradient(120% 140% at 100% 0%,var(--mp-primary-soft),transparent 55%)}
.mp-avatar{position:relative;width:92px;height:92px;flex:none;grid-row:span 2}
.mp-avatar-img{width:92px;height:92px;border-radius:50%;object-fit:cover;display:grid;place-items:center;background:var(--mp-primary-soft);color:var(--mp-primary);font-size:36px;border:3px solid var(--mp-surface);box-shadow:0 2px 10px rgba(15,27,30,.12);overflow:hidden}
.mp-avatar-img img{width:100%;height:100%;object-fit:cover;display:block}
.mp-avatar-btn{position:absolute;inset-inline-end:-2px;bottom:2px;width:32px;height:32px;border-radius:50%;border:2px solid var(--mp-surface);background:var(--mp-primary);color:#fff;display:grid;place-items:center;cursor:pointer;font-size:13px;box-shadow:0 2px 8px rgba(15,27,30,.2)}
.mp-avatar-btn:hover{background:var(--mp-primary-dark)}
.mp-avatar-busy{position:absolute;inset:0;border-radius:50%;background:rgba(15,27,30,.45);display:grid;place-items:center;color:#fff;font-size:20px}
.mp-menu{position:absolute;top:calc(100% + 8px);inset-inline-start:0;z-index:30;min-width:220px;background:var(--mp-surface);border:1px solid var(--mp-border);border-radius:14px;box-shadow:var(--mp-pop);padding:6px}
.mp-menu button{width:100%;display:flex;align-items:center;gap:10px;padding:10px 12px;border:0;border-radius:9px;background:none;color:var(--mp-text);font-size:13.5px;cursor:pointer;text-align:start}
.mp-menu button:hover,.mp-menu button:focus-visible{background:var(--mp-surface-2);outline:none}
.mp-menu button.danger{color:var(--mp-danger)}
.mp-menu .mp-menu-hint{padding:6px 12px 8px;color:var(--mp-faint);font-size:11.5px;border-bottom:1px solid var(--mp-border-soft);margin-bottom:4px}
.mp-id{min-width:0;position:relative}
.mp-name{margin:0;font-family:"Lexend","Inter",sans-serif;font-size:22px;font-weight:700;line-height:1.25;overflow-wrap:anywhere}
.mp[lang="ar"] .mp-name{font-family:inherit}
.mp-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;margin-top:6px;color:var(--mp-muted);font-size:13px}
.mp-meta .sep{width:4px;height:4px;border-radius:50%;background:var(--mp-border)}
.mp-idcode{display:inline-flex;align-items:center;gap:4px;font-variant-numeric:tabular-nums}
.mp-idcode .mp-icon-btn{width:24px;height:24px;font-size:11.5px}
.mp-badges{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;position:relative}
.mp-badge{display:inline-flex;align-items:center;gap:6px;padding:4px 11px;border-radius:999px;font-size:12px;font-weight:600;background:var(--mp-surface-2);color:var(--mp-muted);border:1px solid var(--mp-border-soft)}
.mp-badge .dot{width:7px;height:7px;border-radius:50%;background:currentColor}
.mp-badge.ok{background:var(--mp-success-bg);color:var(--mp-success);border-color:transparent}
.mp-badge.warn{background:var(--mp-warning-bg);color:var(--mp-warning);border-color:transparent}
.mp-badge.info{background:var(--mp-info-bg);color:var(--mp-info);border-color:transparent}
.mp-badge.bad{background:var(--mp-danger-bg);color:var(--mp-danger);border-color:transparent}
.mp-hero-actions{display:flex;align-items:center;gap:8px;grid-row:span 2;align-self:start;position:relative}
.mp-lang{border:1px solid var(--mp-border);background:var(--mp-surface);color:var(--mp-muted);border-radius:10px;padding:8px 12px;font-size:12.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
.mp-lang:hover{color:var(--mp-text)}
.mp-lang[lang="ar"]{font-family:"Noto Sans Arabic",Tahoma,sans-serif}
.mp-complete{grid-column:2 / -1;display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;margin-top:6px;padding-top:14px;border-top:1px solid var(--mp-border-soft);position:relative}
.mp-complete-label{font-size:12.5px;font-weight:600;color:var(--mp-muted);white-space:nowrap}
.mp-meter{flex:0 1 180px;height:6px;border-radius:999px;background:var(--mp-border-soft);overflow:hidden;min-width:90px}
.mp-meter span{display:block;height:100%;border-radius:999px;background:var(--mp-primary);transition:width .4s}
.mp-chip-btn{border:1px dashed var(--mp-border);background:transparent;color:var(--mp-muted);border-radius:999px;padding:3px 10px;font-size:12px;cursor:pointer;display:inline-flex;align-items:center;gap:5px}
.mp-chip-btn:hover{border-color:var(--mp-primary);color:var(--mp-primary)}
.mp-complete.done .mp-complete-label{color:var(--mp-success)}
.mp-complete.done .mp-meter{display:none}
/* layout */
/* personal: view */
.mp-dl{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:0 24px;margin:0}
.mp-dl > div{padding:13px 0;border-bottom:1px solid var(--mp-border-soft);min-width:0}
.mp-dl > div.full{grid-column:1 / -1}
.mp-dl > div.last{border-bottom:0}
.mp-dl dt{font-size:12px;font-weight:600;color:var(--mp-faint);margin-bottom:3px;text-transform:none}
.mp-dl dd{margin:0;font-size:14px;color:var(--mp-text);overflow-wrap:anywhere;white-space:pre-line}
.mp-dl dd.empty{color:var(--mp-faint);font-style:italic}
.mp-dl dd .mp-link{margin-inline-start:10px;vertical-align:middle}
.mp-ltr{direction:ltr;unicode-bidi:isolate;display:inline-block}
.mp-pending{display:flex;gap:8px;align-items:flex-start;margin-top:8px;padding:8px 10px;border-radius:10px;background:var(--mp-info-bg);color:var(--mp-info);font-size:12px;line-height:1.45}
/* personal: edit */
.mp-form{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px 20px}
.mp-field{min-width:0}
.mp-field.full{grid-column:1 / -1}
.mp-field label{display:flex;justify-content:space-between;gap:8px;font-size:12.5px;font-weight:600;color:var(--mp-muted);margin-bottom:6px}
.mp-field label .req{color:var(--mp-danger)}
.mp-input{width:100%;border:1px solid var(--mp-border);background:var(--mp-surface);color:var(--mp-text);border-radius:10px;padding:10px 12px;font:inherit;font-size:14px;transition:border-color .15s,box-shadow .15s}
.mp-input:focus{outline:none;border-color:var(--mp-primary);box-shadow:0 0 0 3px var(--mp-primary-soft)}
.mp-input[readonly]{background:var(--mp-surface-2);color:var(--mp-muted)}
textarea.mp-input{min-height:120px;resize:vertical;line-height:1.55}
.mp-field.invalid .mp-input{border-color:var(--mp-danger);box-shadow:0 0 0 3px var(--mp-danger-bg)}
.mp-err{display:none;margin-top:6px;color:var(--mp-danger);font-size:12px}
.mp-field.invalid .mp-err{display:block}
.mp-help{margin-top:6px;color:var(--mp-faint);font-size:12px;display:flex;justify-content:space-between;gap:10px}
.mp-help .count.over{color:var(--mp-danger);font-weight:600}
.mp-email-row{display:flex;gap:8px;align-items:center}
.mp-email-row .mp-input{flex:1}
.mp-actions{display:flex;justify-content:flex-end;align-items:center;gap:10px;margin-top:20px;padding-top:16px;border-top:1px solid var(--mp-border-soft)}
.mp-actions .note{margin-inline-end:auto;color:var(--mp-faint);font-size:12.5px}
/* training */
.mp-lock{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--mp-faint);background:var(--mp-surface-2);border:1px solid var(--mp-border-soft);border-radius:999px;padding:3px 9px;white-space:nowrap}
.mp-progress{margin:2px 0 14px}
.mp-progress-top{display:flex;justify-content:space-between;align-items:baseline;gap:10px;margin-bottom:8px}
.mp-progress-top strong{font-size:14px}
.mp-progress-top span{font-size:12px;color:var(--mp-muted)}
.mp-bar{position:relative;height:8px;border-radius:999px;background:var(--mp-border-soft);overflow:hidden}
.mp-bar span{position:absolute;inset-block:0;inset-inline-start:0;border-radius:999px;background:linear-gradient(90deg,var(--mp-primary),var(--mp-primary-dark))}
.mp[dir="rtl"] .mp-bar span{background:linear-gradient(270deg,var(--mp-primary),var(--mp-primary-dark))}
.mp-segs{display:flex;gap:4px}
.mp-seg{flex:1;min-width:0}
.mp-seg .mp-bar{height:8px}
.mp-seg .mp-bar span{width:0}
.mp-seg small{display:block;margin-top:6px;font-size:11px;color:var(--mp-faint);text-align:center;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.mp-seg.now small{color:var(--mp-primary);font-weight:700}
.mp-rows{margin:0;display:grid}
.mp-rows > div{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid var(--mp-border-soft);font-size:13px}
.mp-rows dt{color:var(--mp-muted)}
.mp-rows dd{margin:0;font-weight:600;text-align:end}
.mp-empty{display:flex;gap:12px;align-items:flex-start;padding:14px;border-radius:14px;background:var(--mp-surface-2);color:var(--mp-muted);font-size:13px;line-height:1.5}
.mp-empty i{color:var(--mp-faint);margin-top:3px}
/* documents */
.mp-file{display:flex;gap:12px;align-items:center;padding:12px;border:1px solid var(--mp-border-soft);border-radius:14px;background:var(--mp-surface-2)}
.mp-file-ic{width:42px;height:42px;border-radius:11px;display:grid;place-items:center;background:var(--mp-danger-bg);color:var(--mp-danger);font-size:18px;flex:none}
.mp-file-txt{min-width:0;flex:1}
.mp-file-txt strong{display:block;font-size:13.5px}
.mp-file-txt span{display:block;font-size:12px;color:var(--mp-muted);margin-top:2px}
.mp-file-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.mp-drop{display:grid;justify-items:center;text-align:center;gap:6px;padding:22px 16px;border:1.5px dashed var(--mp-border);border-radius:14px;color:var(--mp-muted);transition:border-color .15s,background .15s;cursor:pointer}
.mp-drop i{font-size:22px;color:var(--mp-primary)}
.mp-drop strong{color:var(--mp-text);font-size:13.5px}
.mp-drop span{font-size:12px}
.mp-drop.over,.mp-drop:hover{border-color:var(--mp-primary);background:var(--mp-primary-soft)}
.mp-upbar{margin-top:10px}
.mp-upbar .mp-bar{height:6px}
.mp-upbar small{display:block;margin-top:6px;color:var(--mp-muted);font-size:12px}
/* stacked layout (old structure): full-width cards, filled 2-column grid */
.mp-stack{display:grid;gap:20px;min-width:0}
.mp-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 20px}
.mp-fv{min-width:0}
.mp-fv.full{grid-column:1 / -1}
.mp-fv .lbl{display:block;font-size:12.5px;font-weight:600;color:var(--mp-muted);margin-bottom:6px}
.mp-fv .val{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:42px;padding:9px 12px;border-radius:10px;background:var(--mp-surface-2);border:1px solid var(--mp-border-soft);font-size:14px;overflow-wrap:anywhere}
.mp-fv .val.multi{align-items:flex-start;white-space:pre-line;line-height:1.55}
.mp-fv .val .txt{min-width:0}
.mp-fv .val.empty .txt{color:var(--mp-faint)}
.mp-fv .val .mp-link{flex:none}
.mp-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:16px}
.mp-stats > div{padding:12px 14px;border-radius:12px;background:var(--mp-surface-2);border:1px solid var(--mp-border-soft);min-width:0}
.mp-stats .lbl{display:block;font-size:12px;color:var(--mp-muted);margin-bottom:4px}
.mp-stats strong{font-size:14px;overflow-wrap:anywhere}
#mp-training .mp-progress{margin:0}
#mp-training .mp-progress-top{justify-content:flex-end;margin-bottom:6px}
.mp-cvblock{margin-top:18px;padding-top:16px;border-top:1px solid var(--mp-border-soft)}
.mp-cvblock .mp-file{flex-wrap:wrap}
.mp-cvblock .mp-file-actions{margin:0 0 0 auto}
.mp[dir="rtl"] .mp-cvblock .mp-file-actions{margin:0 auto 0 0}
.mp-cvblock .mp-drop{padding:16px}
@media (max-width:760px){.mp-fields{grid-template-columns:minmax(0,1fr)}.mp-stats{grid-template-columns:repeat(2,minmax(0,1fr))}.mp-cvblock .mp-file-actions{margin:6px 0 0;width:100%}}
/* multi-card main column (trainee) */
.mp-main{display:grid;gap:20px;min-width:0}
.mp-card-head .mp-head-end{display:flex;align-items:center;gap:8px;flex:none}
.mp-private{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;font-weight:600;color:var(--mp-danger);background:var(--mp-danger-bg);border-radius:999px;padding:3px 10px;white-space:nowrap}
.mp-warn{display:flex;gap:10px;align-items:flex-start;margin:0 0 14px;padding:11px 12px;border-radius:12px;background:var(--mp-warning-bg);color:var(--mp-warning);font-size:12.5px;line-height:1.5}
.mp-warn i{margin-top:2px}
.mp-warn .mp-link{color:inherit;text-decoration:underline;margin-inline-start:4px}
select.mp-input{appearance:auto;cursor:pointer}
input[type="date"].mp-input{min-height:42px}
/* dialog + toast */
.mp.mp-modal,.mp.mp-toasts{max-width:none}
.mp-modal{position:fixed;inset:0;z-index:2000;display:grid;place-items:center;padding:20px;background:rgba(15,27,30,.45)}
.mp-dialog{width:100%;max-width:440px;background:var(--mp-surface);color:var(--mp-text);border-radius:20px;box-shadow:var(--mp-pop);padding:24px}
.mp-dialog h3{margin:0 0 8px;font-size:17px;font-family:"Lexend","Inter",sans-serif}
.mp[lang="ar"] .mp-dialog h3,.mp-dialog[lang="ar"] h3{font-family:inherit}
.mp-dialog p{margin:0 0 16px;color:var(--mp-muted);font-size:13.5px;line-height:1.55}
.mp-dialog .mp-field{margin-bottom:14px}
.mp-current-email{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;margin:-4px 0 16px;padding:10px 12px;border-radius:10px;background:var(--mp-surface-2);border:1px solid var(--mp-border-soft);font-size:12.5px;color:var(--mp-muted)}
.mp-current-email strong{color:var(--mp-text);font-weight:600}
.mp-dialog-actions{display:flex;justify-content:flex-end;gap:10px;margin-top:6px}
.mp-dialog .mp-formerr{display:none;margin:0 0 12px;padding:10px 12px;border-radius:10px;background:var(--mp-danger-bg);color:var(--mp-danger);font-size:12.5px}
.mp-dialog .mp-formerr.show{display:block}
.mp-toasts{position:fixed;z-index:2100;bottom:22px;inset-inline-end:22px;display:grid;gap:10px;pointer-events:none}
.mp-toast{pointer-events:auto;display:flex;align-items:center;gap:10px;min-width:240px;max-width:380px;padding:12px 16px;border-radius:12px;background:var(--mp-text);color:var(--mp-surface);box-shadow:var(--mp-pop);font-size:13.5px;animation:mpIn .2s ease-out}
.mp-toast.ok i{color:#7FD6A8}
.mp-toast.err{background:var(--mp-danger);color:#fff}
@keyframes mpIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
.mp-skel{padding:60px 20px;text-align:center;color:var(--mp-muted)}
.mp-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
/* responsive */
@media (max-width:760px){
 .mp-hero{grid-template-columns:auto minmax(0,1fr);padding:20px;gap:14px 16px}
 .mp-avatar,.mp-avatar-img{width:76px;height:76px}
 .mp-avatar{grid-row:auto}
 .mp-avatar-img{font-size:30px}
 .mp-name{font-size:19px}
 .mp-hero{align-items:start}
 .mp-meta{gap:2px 12px}
 .mp-meta .sep{display:none}
 .mp-hero-actions{grid-column:1 / -1;grid-row:auto;order:3}
 .mp-hero-actions .mp-btn.primary{flex:1}
 .mp-complete{grid-column:1 / -1;order:4}
 .mp-card{padding:18px}
 .mp-dl,.mp-form{grid-template-columns:minmax(0,1fr)}
 .mp-dl > div.half-last{border-bottom:1px solid var(--mp-border-soft)}
 .mp-actions.editing{position:sticky;bottom:0;margin:16px -18px -18px;padding:12px 18px;background:var(--mp-surface);border-radius:0 0 var(--radius-lg,22px) var(--radius-lg,22px);box-shadow:0 -6px 16px rgba(15,27,30,.06)}
 .mp-actions .note{display:none}
 .mp-actions .mp-btn{flex:1}
 .mp-toasts{inset-inline:12px;bottom:12px}
 .mp-toast{max-width:none}
}
@media (prefers-reduced-motion:reduce){.mp *{transition:none!important;animation:none!important}}
`;

  function injectAssets() {
    if (!document.getElementById("mp-styles")) {
      const st = document.createElement("style");
      st.id = "mp-styles";
      st.textContent = CSS;
      document.head.appendChild(st);
    }
  }
  function ensureArabicFont() {
    if (document.getElementById("mp-font-ar")) return;
    const l = document.createElement("link");
    l.id = "mp-font-ar";
    l.rel = "stylesheet";
    l.href = "https://fonts.googleapis.com/css2?family=Noto+Sans+Arabic:wght@400;500;600;700&display=swap";
    document.head.appendChild(l);
  }

  // ---------------------------------------------------------- component --
  function mount(root, opts) {
    injectAssets();
    const o = Object.assign({ role: "tot" }, opts || {});
    const state = {
      lang: localStorage.getItem(LANG_KEY) === "ar" ? "ar" : "en",
      profile: null,
      editing: false,
      saving: false,
      draft: null,
      errors: {},
      menuOpen: false,
      photoBusy: false,
      cvProgress: null, // null | 0..100
      loadError: false,
    };
    const t = (k, vars) => fmt((T[state.lang] && T[state.lang][k]) || T.en[k] || k, vars);
    const serverText = (msg) => (state.lang === "ar" && SERVER_AR[msg]) || msg;
    const isTraining = o.role === "tot" || o.role === "trainee";
    const cards = CARDS[o.role] || CARDS.tot;
    const editFields = [].concat(...cards.map((c) => c.fields.filter((f) => !f.special)));
    const fieldByKey = {};
    editFields.forEach((f) => { fieldByKey[f.k] = f; });
    const photoUrl = (f) => `${o.uploads}/photos/${encodeURIComponent(f)}${o.tokenQ || ""}`;
    const cvUrl = (f) => `${o.uploads}/cv/${encodeURIComponent(f)}${o.tokenQ || ""}`;
    const pendingKey = () => `mp_pending_email_${state.profile && state.profile.id}`;

    // ---- toasts (own, translated, same in every role) ----
    let toastBox = document.querySelector(".mp-toasts");
    if (!toastBox) {
      toastBox = document.createElement("div");
      toastBox.className = "mp mp-toasts";
      toastBox.setAttribute("role", "status");
      toastBox.setAttribute("aria-live", "polite");
      document.body.appendChild(toastBox);
    }
    function toast(text, kind) {
      toastBox.setAttribute("dir", state.lang === "ar" ? "rtl" : "ltr");
      toastBox.setAttribute("lang", state.lang);
      const el = document.createElement("div");
      el.className = "mp-toast " + (kind === "err" ? "err" : "ok");
      el.innerHTML = `<i class="fa ${kind === "err" ? "fa-circle-exclamation" : "fa-circle-check"}"></i><span></span>`;
      el.querySelector("span").textContent = text;
      toastBox.appendChild(el);
      setTimeout(() => el.remove(), kind === "err" ? 5200 : 3200);
    }

    // ---- network ----
    async function api(method, path, body) {
      let res;
      try {
        res = await fetch(o.api + path, {
          method,
          headers: Object.assign({ Authorization: `Bearer ${o.token}` }, body ? { "Content-Type": "application/json" } : {}),
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) {
        const err = new Error(t("e_network"));
        err.network = true;
        throw err;
      }
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const err = new Error(serverText((data && data.error) || t("e_generic")));
        err.status = res.status;
        err.data = data || {};
        throw err;
      }
      return data;
    }
    function uploadFile(path, field, file, onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", o.api + path);
        xhr.setRequestHeader("Authorization", `Bearer ${o.token}`);
        if (onProgress) xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
        xhr.onload = () => {
          let data = null;
          try { data = JSON.parse(xhr.responseText); } catch (e) {}
          if (xhr.status >= 200 && xhr.status < 300) resolve(data || {});
          else reject(new Error(serverText((data && data.error) || t("e_generic"))));
        };
        xhr.onerror = () => reject(new Error(t("e_network")));
        const fd = new FormData();
        fd.append(field, file);
        xhr.send(fd);
      });
    }

    // ---- derived ----
    function completeness(p) {
      const items = o.role === "trainee"
        ? [
            ["photo", !!p.photo],
            ["phone", !!p.phone],
            ["email", !!p.email],
            ["dateOfBirth", !!p.dateOfBirth],
            ["address", !!p.address],
            ["highestDegree", !!p.highestDegree],
            ["emergencyContactName", !!(p.emergencyContactName && p.emergencyContactRelationship && p.emergencyContactPhone)],
            ["cv", !!p.cvFile],
          ]
        : [
            ["photo", !!p.photo],
            ["phone", !!p.phone],
            ["email", !!p.email],
            ["specialization", !!p.specialization],
            ["bio", !!p.bio],
            ["cv", !!p.cvFile],
          ];
      const done = items.filter((i) => i[1]).length + 1; // + full name, always set
      return { pct: Math.round((done / (items.length + 1)) * 100), missing: items.filter((i) => !i[1]).map((i) => i[0]) };
    }
    function fmtDate(s) {
      const d = parseDay(s);
      if (!d) return "";
      try {
        return new Intl.DateTimeFormat(state.lang === "ar" ? "ar-u-nu-latn" : "en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(d);
      } catch (e) {
        return String(s).slice(0, 10);
      }
    }
    function fmtIsoDate(iso) {
      if (!iso) return "";
      return fmtDate(new Date(iso).toISOString().slice(0, 10));
    }
    function yearsText(n) {
      if (Number(n) === 1) return t("year1");
      if (Number(n) === 2 && T[state.lang].year2) return t("year2");
      return t("years", { n });
    }
    function trainingInfo(p) {
      const start = parseDay(p.trainingStartDate);
      if (!start) return null;
      const n = Number(p.trainingDurationYears) || 4;
      const end = parseDay(p.trainingEndDate);
      const today = new Date();
      const todayUtc = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
      let pct = end ? ((todayUtc - start.getTime()) / (end.getTime() - start.getTime())) * 100 : 0;
      pct = Math.max(0, Math.min(100, Math.round(pct)));
      let label, kind;
      if (p.trainingStatus === "scheduled") { label = t("st_scheduled", { date: fmtDate(p.trainingStartDate) }); kind = "info"; pct = 0; }
      else if (p.trainingStatus === "completed") { label = t("st_completed"); kind = "ok"; pct = 100; }
      else { label = t("st_active", { y: p.trainingYear || 1, n }); kind = "ok"; }
      return { n, pct, label, kind };
    }
    function roleLabel(p) {
      if (o.role === "trainee") return t("roleTrainee");
      return p.supervisorType === "primary" ? t("roleMt") : t("roleTot");
    }
    function readPending() {
      try {
        const v = JSON.parse(localStorage.getItem(pendingKey()) || "null");
        if (!v || v.until < Date.now() || (state.profile && String(state.profile.email || "").toLowerCase() === v.email)) {
          localStorage.removeItem(pendingKey());
          return null;
        }
        return v;
      } catch (e) {
        return null;
      }
    }

    // ---- render ----
    function render() {
      root.classList.add("mp");
      root.setAttribute("lang", state.lang);
      root.setAttribute("dir", state.lang === "ar" ? "rtl" : "ltr");
      if (state.lang === "ar") ensureArabicFont();
      if (!state.profile) {
        root.innerHTML = state.loadError
          ? `<div class="mp-card mp-skel"><p>${esc(t("loadFailed"))}</p><button class="mp-btn secondary" data-a="retry"><i class="fa fa-rotate-right"></i> ${esc(t("retry"))}</button></div>`
          : `<div class="mp-card mp-skel"><i class="fa fa-spinner fa-spin"></i> ${esc(t("loading"))}</div>`;
        return;
      }
      const p = state.profile;
      const main = cards.map((c, i) => cardHtml(c, p, i === cards.length - 1)).join("");
      root.innerHTML = heroHtml(p) + `<div class="mp-stack">${isTraining ? trainingHtml(p) : ""}${main}</div>`;
    }

    function heroHtml(p) {
      const c = completeness(p);
      const avatar = p.photo
        ? `<img src="${esc(photoUrl(p.photo))}" alt="${esc(t("photo"))}">`
        : `<i class="fa fa-user" aria-hidden="true"></i>`;
      const tr = isTraining ? trainingInfo(p) : null;
      const accountOk = p.status !== "suspended";
      const menu = state.menuOpen
        ? `<div class="mp-menu" role="menu">
             <div class="mp-menu-hint">${esc(t("photoHint"))}</div>
             <button role="menuitem" data-a="photo-upload"><i class="fa fa-arrow-up-from-bracket"></i> ${esc(t("uploadPhoto"))}</button>
             ${p.photo ? `<button role="menuitem" class="danger" data-a="photo-remove"><i class="fa fa-trash-can"></i> ${esc(t("removePhoto"))}</button>` : ""}
           </div>`
        : "";
      const missingChips = c.missing
        .map((m) => `<button type="button" class="mp-chip-btn" data-a="fill" data-k="${m}"><i class="fa fa-plus"></i> ${esc(t("missing_" + m))}</button>`)
        .join("");
      return `
      <section class="mp-card mp-hero" aria-label="${esc(t("pageTitle"))}">
        <div class="mp-avatar">
          <div class="mp-avatar-img">${avatar}</div>
          ${state.photoBusy ? `<div class="mp-avatar-busy"><i class="fa fa-spinner fa-spin"></i></div>` : ""}
          <button type="button" class="mp-avatar-btn" data-a="photo-menu" aria-haspopup="menu" aria-expanded="${state.menuOpen}" aria-label="${esc(t("changePhoto"))}" title="${esc(t("changePhoto"))}"><i class="fa fa-camera"></i></button>
          ${menu}
        </div>
        <div class="mp-id">
          <h2 class="mp-name" dir="auto">${esc(p.full_name)}</h2>
          <div class="mp-meta">
            <span>${esc(roleLabel(p))}</span><span class="sep"></span>
            <span dir="auto">${esc(p.groupName || t("noGroup"))}</span>
            ${p.memberCode ? `<span class="sep"></span><span class="mp-idcode">${esc(t("memberId"))}: <span class="mp-ltr">${esc(p.memberCode)}</span><button type="button" class="mp-icon-btn" data-a="copy-id" aria-label="${esc(t("copy"))}" title="${esc(t("copy"))}"><i class="fa-regular fa-copy"></i></button></span>` : ""}
          </div>
          <div class="mp-badges">
            <span class="mp-badge ${accountOk ? "ok" : "bad"}"><span class="dot"></span>${esc(accountOk ? t("accountActive") : t("accountSuspended"))}</span>
            ${tr ? `<span class="mp-badge ${tr.kind}"><i class="fa fa-graduation-cap"></i>${esc(tr.label)}</span>` : ""}
          </div>
        </div>
        <div class="mp-hero-actions">
          <button type="button" class="mp-lang" data-a="lang" lang="${state.lang === "ar" ? "en" : "ar"}" aria-label="${esc(t("langLabel"))}"><i class="fa fa-language"></i> ${esc(t("langSwitch"))}</button>
          ${state.editing ? "" : `<button type="button" class="mp-btn primary" data-a="edit"><i class="fa fa-pen"></i> ${esc(t("edit"))}</button>`}
        </div>
        <div class="mp-complete ${c.missing.length ? "" : "done"}">
          <span class="mp-complete-label">${c.missing.length ? esc(t("completeness", { n: c.pct })) : `<i class="fa fa-circle-check"></i> ${esc(t("completeAll"))}`}</span>
          <span class="mp-meter" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${c.pct}"><span style="width:${c.pct}%"></span></span>
          ${missingChips}
        </div>
      </section>`;
    }

    // One editable card (Personal / Education / Health & emergency). View
    // mode is a definition list; Edit (one mode for every card, because the
    // trainee's PUT /profile/me always takes the whole profile) turns each
    // into a form. The Save / Cancel bar sits at the end of the last card.
    function optionLabel(f, v) {
      if (!v) return "";
      return f.options && f.options.includes(v) ? t(f.opt + v) : v;
    }
    function viewValue(f, p) {
      const v = p[f.k];
      if (!v) return "";
      if (f.type === "select") return optionLabel(f, v);
      if (f.type === "date") return fmtDate(v);
      return v;
    }
    function inputHtml(f) {
      const d = state.draft;
      const v = d[f.k] == null ? "" : d[f.k];
      const common = `class="mp-input" id="mp-${f.k}" name="${f.k}" aria-describedby="mp-${f.k}-err${f.hint || f.max && f.type === "textarea" ? ` mp-${f.k}-help` : ""}"${f.req ? " required" : ""}`;
      if (f.type === "select") {
        const opts = f.options.slice();
        if (v && !opts.includes(v)) opts.push(v); // a value saved before the list existed is kept
        return `<select ${common}><option value="">${esc(t("notSpecified"))}</option>${opts
          .map((x) => `<option value="${esc(x)}" ${x === v ? "selected" : ""}>${esc(optionLabel(f, x))}</option>`)
          .join("")}</select>`;
      }
      if (f.type === "date") {
        return `<input ${common} type="date" dir="ltr" min="1900-01-01" max="${new Date().toISOString().slice(0, 10)}" value="${esc(String(v).slice(0, 10))}">`;
      }
      if (f.type === "textarea") {
        return `<textarea ${common} dir="auto" maxlength="${f.max}">${esc(v)}</textarea>`;
      }
      const tel = f.type === "tel";
      return `<input ${common} ${tel ? 'dir="ltr" inputmode="tel" placeholder="+961 …"' : 'dir="auto"'}${f.auto ? ` autocomplete="${f.auto}"` : tel && f.k === "phone" ? ' autocomplete="tel"' : ' autocomplete="off"'}${f.ph ? ` placeholder="${esc(t(f.ph))}"` : ""} maxlength="${f.max}" value="${esc(v)}">`;
    }
    function helpHtml(f) {
      if (!f.hint && !(f.max && f.type === "textarea")) return "";
      const len = String(state.draft[f.k] || "").length;
      const count = f.type === "textarea" && f.max
        ? `<span class="count ${len > f.max ? "over" : ""}" data-count="${f.k}">${esc(t("chars", { n: len, max: f.max }))}</span>`
        : "";
      return `<div class="mp-help" id="mp-${f.k}-help"><span>${f.hint ? esc(t(f.hint)) : ""}</span>${count}</div>`;
    }
    function emergencyMissing(p) {
      return !(p.emergencyContactName && p.emergencyContactRelationship && p.emergencyContactPhone);
    }
    // Two columns, never a half-empty row: a half-width field that has no
    // partner next to it (followed by a full-width one, or last) spans both.
    function packFull(fields) {
      let col = 0;
      return fields.map((f, i) => {
        let full = !!f.full;
        if (!full) {
          const next = fields[i + 1];
          if (col === 0 && (!next || next.full)) full = true;
          col = full ? 0 : (col + 1) % 2;
        } else col = 0;
        return full;
      });
    }
    function cardHtml(card, p, isLast) {
      const fullAt = packFull(card.fields);
      const cvBlock = card.cv ? cvBlockHtml(p) : "";
      const pending = readPending();
      const pendingHtml = pending
        ? `<div class="mp-pending"><i class="fa fa-envelope-circle-check"></i><span>${esc(t("pendingEmail", { email: pending.email, min: 60 }))}</span></div>`
        : "";
      const emailAction = `<button type="button" class="mp-link" data-a="email">${esc(p.email ? t("changeEmail") : t("addEmail"))}</button>`;
      const tag = card.private ? `<span class="mp-private"><i class="fa fa-lock"></i>${esc(t("private"))}</span>` : "";
      const head = (icon, editBtn) => `
          <div class="mp-card-head"><div><h3 class="mp-card-title"><i class="fa ${icon}"></i>${esc(t(card.title))}</h3><p class="mp-card-sub">${esc(t(card.sub))}</p></div>${tag || editBtn ? `<div class="mp-head-end">${tag}${editBtn || ""}</div>` : ""}</div>`;

      if (!state.editing) {
        const first = card.fields.find((f) => !f.special);
        const editBtn = cards.length > 1 ? `<button type="button" class="mp-btn ghost sm" data-a="edit" data-k="${first.k}"><i class="fa fa-pen"></i> ${esc(t("editSection"))}</button>` : "";
        const warn = card.id === "health" && emergencyMissing(p)
          ? `<div class="mp-warn" role="note"><i class="fa fa-triangle-exclamation"></i><span>${esc(t("emMissing"))}<button type="button" class="mp-link" data-a="edit" data-k="emergencyContactName">${esc(t("addEmergency"))}</button></span></div>`
          : "";
        const rows = card.fields.map((f, i) => {
          const cls = fullAt[i] ? "mp-fv full" : "mp-fv";
          if (f.special === "email") {
            const v = p.email;
            return `<div class="${cls}"><span class="lbl">${esc(t("email"))}</span><div class="val ${v ? "" : "empty"}"><span class="txt">${v ? `<span class="mp-ltr">${esc(v)}</span>` : esc(t("notSet"))}</span>${emailAction}</div>${pendingHtml}</div>`;
          }
          const v = viewValue(f, p);
          const ltr = f.type === "tel" || f.type === "date";
          const multi = f.type === "textarea" ? " multi" : "";
          return `<div class="${cls}"><span class="lbl">${esc(t(f.label))}</span><div class="val${multi} ${v ? "" : "empty"}" ${v && !ltr ? 'dir="auto"' : ""}><span class="txt">${v ? (f.type === "tel" ? `<span class="mp-ltr">${esc(v)}</span>` : esc(v)) : esc(t("notSet"))}</span></div></div>`;
        }).join("");
        return `
        <section class="mp-card" id="mp-${card.id}">
          ${head(card.icon, editBtn)}
          ${warn}
          <div class="mp-fields">${rows}</div>
          ${cvBlock}
        </section>`;
      }

      const fields = card.fields.map((f, i) => {
        if (f.special === "email") {
          return `
          <div class="mp-field full" data-f="email">
            <label for="mp-email"><span>${esc(t("email"))}</span></label>
            <div class="mp-email-row"><input class="mp-input" id="mp-email" dir="ltr" readonly value="${esc(p.email || "")}" placeholder="${esc(t("notSet"))}"><button type="button" class="mp-btn secondary sm" data-a="email">${esc(p.email ? t("changeEmail") : t("addEmail"))}</button></div>${pendingHtml}
          </div>`;
        }
        return `
          <div class="mp-field ${fullAt[i] ? "full" : ""} ${state.errors[f.k] ? "invalid" : ""}" data-f="${f.k}">
            <label for="mp-${f.k}"><span>${esc(t(f.label))}${f.req ? ' <span class="req" aria-hidden="true">*</span>' : ""}</span></label>
            ${inputHtml(f)}
            <div class="mp-err" id="mp-${f.k}-err">${esc(state.errors[f.k] || "")}</div>
            ${helpHtml(f)}
          </div>`;
      }).join("");
      const actions = isLast
        ? `<div class="mp-actions editing">
            <span class="note" data-dirty-note>${isDirty() ? esc(t("unsaved")) : ""}</span>
            <button type="button" class="mp-btn ghost" data-a="cancel">${esc(t("cancel"))}</button>
            <button type="button" class="mp-btn primary" data-a="save" ${state.saving || !isDirty() ? "disabled" : ""}>${state.saving ? `<i class="fa fa-spinner fa-spin"></i> ${esc(t("saving"))}` : `<i class="fa fa-check"></i> ${esc(t("save"))}`}</button>
          </div>`
        : "";
      return `
      <section class="mp-card" id="mp-${card.id}">
        ${head(card.id === "personal" ? "fa-user-pen" : card.icon)}
        <form class="mp-form" novalidate data-form="${card.id}">${fields}</form>
        ${cvBlock}
        ${actions}
      </section>`;
    }

    function trainingHtml(p) {
      const tr = trainingInfo(p);
      const head = `<div class="mp-card-head"><h3 class="mp-card-title"><i class="fa fa-graduation-cap"></i>${esc(t("training"))}</h3><span class="mp-lock"><i class="fa fa-lock"></i>${esc(t("trainingManaged"))}</span></div>`;
      if (!tr) return `<section class="mp-card" id="mp-training">${head}<div class="mp-empty"><i class="fa fa-calendar-xmark"></i><span>${esc(t("trainingEmpty"))}</span></div></section>`;
      // One segment per training year, filled up to today; the current
      // year's label is highlighted.
      const done = (tr.pct / 100) * tr.n;
      const segs = Array.from({ length: tr.n }, (_, i) => {
        const fill = Math.max(0, Math.min(1, done - i)) * 100;
        const now = done > i && done < i + 1;
        return `<div class="mp-seg ${now ? "now" : ""}"><div class="mp-bar"><span style="width:${fill.toFixed(1)}%"></span></div><small>${esc(t("yearN", { n: i + 1 }))}</small></div>`;
      }).join("");
      return `
      <section class="mp-card" id="mp-training">
        ${head}
        <div class="mp-progress">
          <div class="mp-progress-top"><span>${esc(t("progress", { n: tr.pct }))}</span></div>
          <div class="mp-segs" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${tr.pct}" aria-label="${esc(t("training"))}">${segs}</div>
        </div>
        <div class="mp-stats">
          <div><span class="lbl">${esc(t("startDate"))}</span><strong>${esc(fmtDate(p.trainingStartDate))}</strong></div>
          <div><span class="lbl">${esc(t("duration"))}</span><strong>${esc(yearsText(tr.n))}</strong></div>
          <div><span class="lbl">${esc(t("endDate"))}</span><strong>${esc(fmtDate(p.trainingEndDate))}</strong></div>
          <div><span class="lbl">${esc(t("status"))}</span><strong>${esc(tr.label)}</strong></div>
        </div>
      </section>`;
    }

    function cvBlockHtml(p) {
      const progress =
        state.cvProgress != null
          ? `<div class="mp-upbar"><div class="mp-bar"><span style="width:${state.cvProgress}%"></span></div><small>${esc(t("uploading", { n: state.cvProgress }))}</small></div>`
          : "";
      let body;
      if (p.cvFile) {
        const meta = p.cvInfo ? t("cvMeta", { size: fmtSize(p.cvInfo.size), date: fmtIsoDate(p.cvInfo.uploadedAt) }) : t("cvMetaNoInfo");
        body = `
          <div class="mp-file">
            <div class="mp-file-ic"><i class="fa fa-file-pdf"></i></div>
            <div class="mp-file-txt"><strong>${esc(t("cv"))}</strong><span>${esc(meta)}</span></div>
          <div class="mp-file-actions">
            <a class="mp-btn secondary sm" href="${esc(cvUrl(p.cvFile))}" target="_blank" rel="noopener"><i class="fa fa-up-right-from-square"></i> ${esc(t("view"))}</a>
            <button type="button" class="mp-btn secondary sm" data-a="cv-pick" ${state.cvProgress != null ? "disabled" : ""}><i class="fa fa-arrow-up-from-bracket"></i> ${esc(t("replace"))}</button>
            <button type="button" class="mp-btn danger-ghost sm" data-a="cv-remove" ${state.cvProgress != null ? "disabled" : ""}><i class="fa fa-trash-can"></i> ${esc(t("remove"))}</button>
          </div>
          </div>${progress}`;
      } else {
        body = `
          <div class="mp-drop" data-drop="cv" role="button" tabindex="0" data-a="cv-pick" aria-label="${esc(t("uploadCv"))}">
            <i class="fa fa-file-arrow-up"></i>
            <strong>${esc(t("uploadCv"))}</strong>
            <span>${esc(t("uploadCvHint"))}</span>
          </div>${progress}`;
      }
      return `<div class="mp-cvblock" id="mp-documents">${body}</div>`;
    }

    // ---- editing ----
    function draftFrom(p) {
      const d = {};
      editFields.forEach((f) => {
        const v = p[f.k] == null ? "" : String(p[f.k]);
        d[f.k] = f.type === "date" ? v.slice(0, 10) : v;
      });
      return d;
    }
    function isDirty() {
      if (!state.editing || !state.draft || !state.profile) return false;
      const base = draftFrom(state.profile);
      return Object.keys(base).some((k) => String(state.draft[k] || "").trim() !== String(base[k] || "").trim());
    }
    function validate() {
      const d = state.draft;
      const base = draftFrom(state.profile);
      const e = {};
      const today = new Date().toISOString().slice(0, 10);
      editFields.forEach((f) => {
        const v = String(d[f.k] || "").trim();
        if (f.req && !v) { e[f.k] = t("e_required"); return; }
        if (!v) return;
        if (f.max && v.length > f.max) { e[f.k] = t("e_long", { n: f.max }); return; }
        // Like the server: a phone saved before the format check existed
        // must not block an unrelated save, so only a changed one is checked.
        if (f.type === "tel" && normalizePhone(v) !== normalizePhone(base[f.k]) && !validPhone(v)) e[f.k] = t("e_phone");
        if (f.type === "date" && v !== base[f.k]) {
          const day = parseDay(v);
          if (!day || day.toISOString().slice(0, 10) !== v || v < "1900-01-01" || v > today) e[f.k] = t("e_date");
        }
      });
      return e;
    }
    function startEdit(focusKey) {
      state.editing = true;
      state.draft = draftFrom(state.profile);
      state.errors = {};
      render();
      const el = root.querySelector(`#mp-${focusKey || "full_name"}`);
      if (el) {
        el.focus({ preventScroll: true });
        const f = el.closest(".mp-field") || el;
        if (f.scrollIntoView) f.scrollIntoView({ block: "center", behavior: "smooth" });
      }
    }
    function cancelEdit() {
      state.editing = false;
      state.draft = null;
      state.errors = {};
      render();
    }
    async function save() {
      state.errors = validate();
      if (Object.keys(state.errors).length) {
        render();
        const first = root.querySelector(".mp-field.invalid .mp-input");
        if (first) first.focus();
        return;
      }
      state.saving = true;
      render();
      const d = state.draft;
      // The whole editable profile is sent every time (the server writes
      // every field it accepts). Never the email (own flow) and never the
      // training dates (set by the Master Trainer / Admin).
      const payload = {};
      editFields.forEach((f) => {
        const v = String(d[f.k] == null ? "" : d[f.k]);
        payload[f.k] = f.type === "tel" ? normalizePhone(v) : v.trim();
      });
      try {
        const updated = await api("PUT", "/profile/me", payload);
        state.saving = false;
        state.editing = false;
        state.draft = null;
        // The PUT response is the same complete shape as GET; keep anything
        // it doesn't repeat (e.g. the notice flag) from what we had.
        setProfile(Object.assign({}, state.profile, updated));
        toast(t("saved"), "ok");
      } catch (err) {
        state.saving = false;
        const f = err.data && err.data.field;
        if (f && fieldByKey[f]) state.errors[f] = err.message;
        if (err.data && Array.isArray(err.data.missingFields)) {
          err.data.missingFields.forEach((label) => { const k = MISSING_TO_KEY[label]; if (k && fieldByKey[k]) state.errors[k] = t("e_required"); });
        }
        render();
        const first = root.querySelector(".mp-field.invalid .mp-input");
        if (first) first.focus();
        toast(err.message, "err");
      }
    }

    // ---- photo ----
    function pickFile(accept, onFile) {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = accept;
      input.style.cssText = "position:fixed;top:-9999px;left:-9999px";
      document.body.appendChild(input);
      input.addEventListener("change", () => {
        const f = input.files && input.files[0];
        input.remove();
        if (f) onFile(f);
      });
      input.addEventListener("cancel", () => input.remove());
      input.click();
    }
    async function uploadPhoto(file) {
      if (!PHOTO_TYPES.includes(file.type)) return toast(t("e_photoType"), "err");
      if (file.size > PHOTO_MAX) return toast(t("e_photoSize"), "err");
      state.photoBusy = true;
      render();
      try {
        const r = await uploadFile("/profile/photo", "photo", file);
        state.photoBusy = false;
        setProfile(Object.assign({}, state.profile, { photo: r.photo }));
        toast(t("photoUpdated"), "ok");
      } catch (err) {
        state.photoBusy = false;
        render();
        toast(err.message, "err");
      }
    }
    async function removePhoto() {
      if (!(await confirmDialog(t("confirmRemovePhotoTitle"), t("confirmRemovePhotoBody"), t("remove")))) return;
      state.photoBusy = true;
      render();
      try {
        await api("DELETE", "/profile/photo");
        state.photoBusy = false;
        setProfile(Object.assign({}, state.profile, { photo: null }));
        toast(t("photoRemoved"), "ok");
      } catch (err) {
        state.photoBusy = false;
        render();
        toast(err.message, "err");
      }
    }

    // ---- CV ----
    async function uploadCv(file) {
      const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
      if (!isPdf) return toast(t("e_cvType"), "err");
      if (file.size > CV_MAX) return toast(t("e_cvSize"), "err");
      state.cvProgress = 0;
      render();
      try {
        const r = await uploadFile("/profile/cv", "cv", file, (n) => {
          state.cvProgress = n;
          const bar = root.querySelector(".mp-upbar");
          if (bar) {
            bar.querySelector(".mp-bar span").style.width = n + "%";
            bar.querySelector("small").textContent = t("uploading", { n });
          }
        });
        state.cvProgress = null;
        setProfile(Object.assign({}, state.profile, { cvFile: r.cvFile, cvInfo: r.cvInfo || null }));
        toast(t("cvUpdated"), "ok");
      } catch (err) {
        state.cvProgress = null;
        render();
        toast(err.message, "err");
      }
    }
    async function removeCv() {
      if (!(await confirmDialog(t("confirmRemoveCvTitle"), t(o.role === "trainee" ? "confirmRemoveCvBodyTrainee" : "confirmRemoveCvBody"), t("remove")))) return;
      try {
        await api("DELETE", "/profile/cv");
        setProfile(Object.assign({}, state.profile, { cvFile: null, cvInfo: null }));
        toast(t("cvRemoved"), "ok");
      } catch (err) {
        toast(err.message, "err");
      }
    }

    // ---- dialogs (never the browser's confirm()) ----
    function openDialog(html, onReady) {
      const wrap = document.createElement("div");
      wrap.className = "mp mp-modal";
      wrap.setAttribute("dir", state.lang === "ar" ? "rtl" : "ltr");
      wrap.setAttribute("lang", state.lang);
      wrap.innerHTML = `<div class="mp-dialog" role="dialog" aria-modal="true">${html}</div>`;
      document.body.appendChild(wrap);
      const prevFocus = document.activeElement;
      const close = () => {
        wrap.remove();
        document.removeEventListener("keydown", onKey);
        if (prevFocus && prevFocus.focus) prevFocus.focus();
      };
      const onKey = (e) => {
        if (e.key === "Escape") close();
        if (e.key === "Tab") {
          const f = wrap.querySelectorAll("button,input,a[href]");
          if (!f.length) return;
          const first = f[0], last = f[f.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      };
      document.addEventListener("keydown", onKey);
      wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close(); });
      onReady(wrap, close);
    }
    function confirmDialog(title, body, okLabel) {
      return new Promise((resolve) => {
        openDialog(
          `<h3>${esc(title)}</h3><p>${esc(body)}</p><div class="mp-dialog-actions"><button type="button" class="mp-btn ghost" data-d="no">${esc(t("cancel"))}</button><button type="button" class="mp-btn danger" data-d="yes"><i class="fa fa-trash-can"></i> ${esc(okLabel)}</button></div>`,
          (wrap, close) => {
            let answered = false;
            const done = (v) => { if (answered) return; answered = true; close(); resolve(v); };
            wrap.querySelector('[data-d="no"]').addEventListener("click", () => done(false));
            wrap.querySelector('[data-d="yes"]').addEventListener("click", () => done(true));
            const obs = new MutationObserver(() => { if (!wrap.isConnected) { obs.disconnect(); done(false); } });
            obs.observe(document.body, { childList: true });
            wrap.querySelector('[data-d="no"]').focus();
          }
        );
      });
    }
    function emailDialog() {
      const p = state.profile;
      openDialog(
        `<h3>${esc(t("emailDialogTitle"))}</h3>
         <p>${esc(t("emailDialogBody"))}</p>
         ${p.email ? `<div class="mp-current-email"><span>${esc(t("currentEmail"))}</span><strong class="mp-ltr">${esc(p.email)}</strong></div>` : ""}
         <div class="mp-formerr" role="alert"></div>
         <div class="mp-field" data-f="newEmail"><label for="mp-newEmail">${esc(t("newEmail"))}</label><input class="mp-input" id="mp-newEmail" type="email" dir="ltr" autocomplete="email" value="" placeholder="name@example.com"><div class="mp-err"></div></div>
         <div class="mp-field" data-f="currentPassword"><label for="mp-curpw">${esc(t("currentPassword"))}</label><input class="mp-input" id="mp-curpw" type="password" autocomplete="current-password"><div class="mp-err"></div></div>
         <div class="mp-dialog-actions"><button type="button" class="mp-btn ghost" data-d="no">${esc(t("cancel"))}</button><button type="button" class="mp-btn primary" data-d="send"><i class="fa fa-paper-plane"></i> ${esc(t("sendLink"))}</button></div>`,
        (wrap, close) => {
          const emailEl = wrap.querySelector("#mp-newEmail");
          const pwEl = wrap.querySelector("#mp-curpw");
          const sendBtn = wrap.querySelector('[data-d="send"]');
          const formErr = wrap.querySelector(".mp-formerr");
          const setErr = (key, msg) => {
            const f = wrap.querySelector(`[data-f="${key}"]`);
            f.classList.toggle("invalid", !!msg);
            f.querySelector(".mp-err").textContent = msg || "";
          };
          wrap.querySelector('[data-d="no"]').addEventListener("click", close);
          const submit = async () => {
            formErr.classList.remove("show");
            const email = emailEl.value.trim();
            const pw = pwEl.value;
            setErr("newEmail", validEmail(email) ? "" : t("e_email"));
            setErr("currentPassword", pw ? "" : t("e_password"));
            if (!validEmail(email)) return emailEl.focus();
            if (!pw) return pwEl.focus();
            sendBtn.disabled = true;
            sendBtn.innerHTML = `<i class="fa fa-spinner fa-spin"></i> ${esc(t("sending"))}`;
            try {
              const r = await api("POST", "/profile/email-change", { newEmail: email, currentPassword: pw });
              localStorage.setItem(pendingKey(), JSON.stringify({ email: r.email, until: Date.now() + (r.expiresInMinutes || 60) * 60000 }));
              close();
              render();
              toast(t("linkSent", { email: r.email }), "ok");
            } catch (err) {
              sendBtn.disabled = false;
              sendBtn.innerHTML = `<i class="fa fa-paper-plane"></i> ${esc(t("sendLink"))}`;
              if (err.data && err.data.code === "wrong_password") { setErr("currentPassword", err.message); pwEl.select(); }
              else if (err.status === 409 || err.status === 400) { setErr("newEmail", err.message); emailEl.focus(); }
              else { formErr.textContent = err.message; formErr.classList.add("show"); }
            }
          };
          sendBtn.addEventListener("click", submit);
          wrap.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); submit(); } });
          emailEl.focus();
        }
      );
    }

    // ---- state ----
    function setProfile(p) {
      state.profile = p;
      render();
      if (typeof o.onChange === "function") o.onChange(p);
    }
    async function load() {
      state.loadError = false;
      render();
      try {
        setProfile(await api("GET", "/profile/me"));
      } catch (err) {
        state.loadError = true;
        render();
      }
    }

    // ---- events (delegated, so re-rendering never loses handlers) ----
    root.addEventListener("click", (e) => {
      // Marked so the document-level outside-click handler below ignores it:
      // re-rendering detaches e.target, so root.contains() can't tell.
      e.mpHandled = true;
      const el = e.target.closest("[data-a]");
      if (!el || !root.contains(el)) {
        if (state.menuOpen && !e.target.closest(".mp-menu")) { state.menuOpen = false; render(); }
        return;
      }
      const a = el.getAttribute("data-a");
      if (a !== "photo-menu" && state.menuOpen) state.menuOpen = false;
      switch (a) {
        case "retry": return load();
        case "lang":
          state.lang = state.lang === "ar" ? "en" : "ar";
          localStorage.setItem(LANG_KEY, state.lang);
          if (state.editing) state.errors = validateSilently();
          return render();
        case "edit": return startEdit(el.getAttribute("data-k") || undefined);
        case "cancel": return cancelEdit();
        case "save": return save();
        case "email": return emailDialog();
        case "photo-menu":
          state.menuOpen = !state.menuOpen;
          render();
          if (state.menuOpen) { const b = root.querySelector(".mp-menu button"); if (b) b.focus(); }
          return;
        case "photo-upload": render(); return pickFile(PHOTO_TYPES.join(","), uploadPhoto);
        case "photo-remove": render(); return removePhoto();
        case "cv-pick": return pickFile("application/pdf,.pdf", uploadCv);
        case "cv-remove": return removeCv();
        case "copy-id":
          if (navigator.clipboard && state.profile.memberCode) navigator.clipboard.writeText(state.profile.memberCode).then(() => toast(t("copied"), "ok"), () => {});
          return;
        case "fill": {
          const k = el.getAttribute("data-k");
          if (k === "photo") { state.menuOpen = true; render(); const b = root.querySelector(".mp-menu button"); if (b) b.focus(); return; }
          if (k === "cv") return pickFile("application/pdf,.pdf", uploadCv);
          if (k === "email") return emailDialog();
          if (!state.editing) return startEdit(k);
          const input = root.querySelector(`#mp-${k}`);
          if (input) input.focus();
          return;
        }
      }
    });
    function validateSilently() {
      const e = validate();
      const kept = {};
      Object.keys(state.errors).forEach((k) => { if (e[k]) kept[k] = e[k]; });
      return kept;
    }
    root.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && state.menuOpen) { state.menuOpen = false; render(); const b = root.querySelector('[data-a="photo-menu"]'); if (b) b.focus(); }
      const drop = e.target.closest && e.target.closest('[data-drop="cv"]');
      if (drop && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); pickFile("application/pdf,.pdf", uploadCv); }
    });
    root.addEventListener("input", (e) => {
      if (!state.editing || !e.target.name || !(e.target.name in state.draft)) return;
      state.draft[e.target.name] = e.target.value;
      if (state.errors[e.target.name]) {
        delete state.errors[e.target.name];
        const f = e.target.closest(".mp-field");
        if (f) f.classList.remove("invalid");
      }
      const fdef = fieldByKey[e.target.name];
      if (fdef && fdef.type === "textarea" && fdef.max) {
        const c = root.querySelector(`[data-count="${e.target.name}"]`);
        if (c) { c.textContent = t("chars", { n: e.target.value.length, max: fdef.max }); c.classList.toggle("over", e.target.value.length > fdef.max); }
      }
      const dirty = isDirty();
      const btn = root.querySelector('[data-a="save"]');
      if (btn && !state.saving) btn.disabled = !dirty;
      const note = root.querySelector("[data-dirty-note]");
      if (note) note.textContent = dirty ? t("unsaved") : "";
    });
    root.addEventListener("dragover", (e) => {
      const d = e.target.closest && e.target.closest('[data-drop="cv"]');
      if (d) { e.preventDefault(); d.classList.add("over"); }
    });
    root.addEventListener("dragleave", (e) => {
      const d = e.target.closest && e.target.closest('[data-drop="cv"]');
      if (d) d.classList.remove("over");
    });
    root.addEventListener("drop", (e) => {
      const d = e.target.closest && e.target.closest('[data-drop="cv"]');
      if (!d) return;
      e.preventDefault();
      d.classList.remove("over");
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (f) uploadCv(f);
    });
    document.addEventListener("click", (e) => {
      if (e.mpHandled) return;
      if (state.menuOpen && !root.contains(e.target)) { state.menuOpen = false; render(); }
    });
    window.addEventListener("beforeunload", (e) => {
      if (isDirty()) { e.preventDefault(); e.returnValue = ""; }
    });

    if (o.initialProfile) setProfile(o.initialProfile);
    else load();

    return {
      refresh: load,
      setProfile,
      isDirty,
      get profile() { return state.profile; },
    };
  }

  window.MyProfile = { mount };
})();
