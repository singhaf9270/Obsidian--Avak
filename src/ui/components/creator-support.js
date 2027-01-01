/** @param {HTMLElement} container
 * @param {string} language */
export function renderCreatorSupport(container, language) {
  const fa = language === "fa";
  const doc = container.ownerDocument;
  /** @param {HTMLElement} parent
   * @param {string} tag
   * @param {string} [cls]
   * @param {string} [text]
   * @returns {HTMLElement} */
  function el(parent, tag, cls, text) {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent.appendChild(node);
    return node;
  }
  /** @param {HTMLElement} parent
   * @param {string} cls
   * @param {string} url
   * @param {string} label
   * @returns {HTMLElement} */
  function link(parent, cls, url, label) {
    const node = el(parent, "a", cls);
    node.setAttribute("href", url);
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
    node.setAttribute("aria-label", label);
    return node;
  }
  /** @param {HTMLElement} parent
   * @param {string} type */
  function logo(parent, type) {
    const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", type === "bale" ? "0 0 64 64" : "0 0 24 24");
    svg.setAttribute("width", "28");
    svg.setAttribute("height", "28");
    svg.setAttribute("aria-hidden", "true");
    /** @param {string} tag
     * @param {Record<string, string>} attrs */
    function shape(tag, attrs) {
      const node = doc.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      svg.appendChild(node);
    }
    if (type === "bale") {
      shape("circle", { cx: "32", cy: "32", r: "30", fill: "#22A06B" });
      shape("path", { d: "M20 33 L28 41 L46 23", fill: "none", stroke: "#fff", "stroke-width": "6", "stroke-linecap": "round", "stroke-linejoin": "round" });
    } else if (type === "telegram") {
      shape("path", { fill: "#229ED9", d: "M9.78 18.65l.28-4.23 7.68-6.92c.34-.31-.07-.46-.52-.19L7.74 13.3 3.64 12c-.88-.25-.89-.86.2-1.3l15.97-6.16c.73-.33 1.43.18 1.15 1.3l-2.72 12.81c-.19.91-.74 1.13-1.5.71L12.6 16.3l-1.99 1.93c-.23.23-.42.42-.83.42z" });
    } else if (type === "youtube") {
      shape("path", { fill: "#FF0000", d: "M23.5 6.2a3 3 0 0 0-2.1-2.1C19.5 3.5 12 3.5 12 3.5s-7.5 0-9.4.6A3 3 0 0 0 .5 6.2 31 31 0 0 0 0 12a31 31 0 0 0 .5 5.8 3 3 0 0 0 2.1 2.1c1.9.6 9.4.6 9.4.6s7.5 0 9.4-.6a3 3 0 0 0 2.1-2.1A31 31 0 0 0 24 12a31 31 0 0 0-.5-5.8z" });
      shape("path", { fill: "#fff", d: "M9.6 8.4v7.2l6.2-3.6z" });
    } else {
      shape("path", { d: "M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.7l-1.1-1.1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8Z", fill: "none", stroke: "currentColor", "stroke-width": "1.6", "stroke-linejoin": "round" });
    }
    parent.appendChild(svg);
  }
  const root = el(container, "section", "ot-support");
  root.setAttribute("dir", fa ? "rtl" : "ltr");
  root.setAttribute("aria-label", fa ? "ارتباط با ما و حمایت" : "Connect and support");
  el(root, "h3", "ot-contact-heading", fa ? "همراه ما باشید" : "Stay connected");
  el(root, "p", "ot-contact-intro", fa ? "آموزش‌ها، تازه‌ها و نکته‌های کاربردی ابسیدین را در کانال‌های ما دنبال کنید." : "Follow our channels for Obsidian tutorials, updates and practical tips.");
  const grid = el(root, "div", "ot-channel-grid");
  const channels = [
    ["bale", fa ? "بله" : "Bale", "https://ble.ir/obsidiantut"],
    ["telegram", fa ? "تلگرام" : "Telegram", "https://t.me/obsidiantut"],
    ["youtube", fa ? "یوتیوب" : "YouTube", "https://youtube.com/@obsidiantut"],
  ];
  for (const [type, name, url] of channels) {
    const card = link(grid, "ot-channel", url, (fa ? "عضویت در کانال " : "Join our ") + name);
    logo(el(card, "span", "ot-channel-logo"), type);
    el(card, "span", "ot-channel-name", name);
    const handle = el(card, "span", "ot-channel-handle", "@obsidiantut");
    handle.setAttribute("dir", "ltr");
    el(card, "span", "ot-channel-join", fa ? "عضویت در کانال ↗" : "Join channel ↗");
  }
  const donate = el(root, "div", "ot-donation");
  logo(el(donate, "span", "ot-donation-symbol"), "heart");
  const copy = el(donate, "div", "ot-donation-copy");
  el(copy, "h4", "ot-donation-title", fa ? "همراه ما باشید" : "Stay connected");
  el(copy, "p", "ot-donation-desc", fa ? "برای دنبال کردن آموزش‌ها و اطلاع از تازه‌های پروژه، به کانال بله ما بپیوندید." : "Join our Bale channel for tutorials and project updates.");
  const button = link(donate, "ot-donation-button", "https://ble.ir/obsidiantut/", fa ? "مشاهده کانال بله" : "Visit the Bale channel");
  button.textContent = fa ? "ورود به کانال ↗" : "Open channel ↗";
}
