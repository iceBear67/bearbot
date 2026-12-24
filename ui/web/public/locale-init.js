(function () {
  var locale = null;
  try {
    locale = window.localStorage.getItem("bearbot-ui-locale");
  } catch (e) {}
  if (locale !== "zh-CN" && locale !== "en-US") {
    locale = null;
    var languages = navigator.languages && navigator.languages.length > 0
      ? navigator.languages
      : navigator.language
        ? [navigator.language]
        : [];
    for (var i = 0; i < languages.length; i++) {
      var lang = String(languages[i]).toLowerCase();
      if (lang.indexOf("zh") === 0) {
        locale = "zh-CN";
        break;
      }
      if (lang.length > 0) {
        locale = "en-US";
        break;
      }
    }
    if (!locale) locale = "zh-CN";
  }
  document.documentElement.lang = locale;
  if (locale === "en-US") document.title = "bearbot Console";
})();
