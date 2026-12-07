(() => {
  const form = document.getElementById("card");
  const status = document.getElementById("status");
  const digitValue = (id) =>
    document.getElementById(id).value.replace(/\D/g, "");
  let submitting = false;
  let configured = false;
  function send(message) {
    const text = JSON.stringify(message);
    if (window.ipc?.postMessage) window.ipc.postMessage(text);
    else if (window.chrome?.webview) window.chrome.webview.postMessage(text);
  }
  function valid() {
    const number = digitValue("number");
    const expiry = digitValue("expiry");
    const cvc = digitValue("cvc");
    const month = Number(expiry.slice(0, 2));
    const year = 2000 + Number(expiry.slice(2));
    const today = new Date();
    return (
      /^\d{12,19}$/.test(number) &&
      expiry.length === 4 &&
      month >= 1 &&
      month <= 12 &&
      (year > today.getFullYear() ||
        (year === today.getFullYear() && month >= today.getMonth() + 1)) &&
      /^\d{3,4}$/.test(cvc) &&
      !!document.getElementById("name").value.trim()
    );
  }
  function update() {
    const complete = valid();
    document.getElementById("submit").disabled = !complete || submitting;
    send({ kind: "complete", value: complete });
    return complete;
  }
  function metadata() {
    const number = digitValue("number");
    return {
      last_4: number.slice(-4),
      brand: number.startsWith("4")
        ? "visa"
        : /^5[1-5]|^2[2-7]/.test(number)
          ? "mastercard"
          : /^3[47]/.test(number)
            ? "amex"
            : "unknown",
      expires_month: Number(digitValue("expiry").slice(0, 2)),
      expires_year: 2000 + Number(digitValue("expiry").slice(2)),
    };
  }
  async function complete() {
    if (submitting) return;
    if (!update()) {
      status.textContent = "Проверьте номер, срок, CVC и имя.";
      send({ kind: "invalid", message: "Заполните поля карты" });
      return;
    }
    submitting = true;
    update();
    const result = await fetch("/desktop-payment-entry/tokenize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(metadata()),
    }).then(
      async (response) => {
        const data = await response.json();
        return response.ok ? { data } : { error: data.message };
      },
      () => ({ error: "Локальный сервер недоступен" }),
    );
    submitting = false;
    if (result.error) {
      status.textContent = result.error;
      update();
      return;
    }
    document.getElementById("number").value = "";
    document.getElementById("cvc").value = "";
    send({
      kind: "confirmed",
      paymentMethod: result.data.id,
      status: "succeeded",
    });
    status.textContent = "Тестовый способ оплаты передан клиенту.";
    fetch("/desktop-payment-entry/diagnostics", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "confirmed" }),
    }).then(
      () => undefined,
      () => undefined,
    );
  }
  function receive(message) {
    const data = typeof message === "string" ? JSON.parse(message) : message;
    if (!data || typeof data !== "object") return;
    const method = data.method ?? data.kind ?? data.type;
    if (method === "init") {
      configured = true;
      send({ kind: "ready" });
      send({ kind: "step", step: "payment" });
      update();
      status.textContent = "Введите карту для локальной проверки.";
    } else if (method === "next" || method === "confirm") complete();
    else if (method === "back") send({ kind: "step", step: "payment" });
    if (["init", "next", "confirm"].includes(method))
      fetch("/desktop-payment-entry/diagnostics", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: method }),
      }).then(
        () => undefined,
        () => undefined,
      );
  }
  window.chrome?.webview?.addEventListener("message", (event) =>
    receive(event.data),
  );
  window.addEventListener("message", (event) => {
    if (event.origin === location.origin) receive(event.data);
  });
  form.addEventListener("input", update);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    complete();
  });
  document.getElementById("number").addEventListener("input", (event) => {
    event.target.value = event.target.value
      .replace(/\D/g, "")
      .slice(0, 19)
      .replace(/(.{4})/g, "$1 ")
      .trim();
  });
  document.getElementById("expiry").addEventListener("input", (event) => {
    event.target.value = event.target.value
      .replace(/\D/g, "")
      .slice(0, 4)
      .replace(/^(\d{2})(\d)/, "$1/$2");
  });
  send({ kind: "hello", schema: "1.2", features: [] });
  setTimeout(() => {
    if (!configured)
      status.textContent =
        "Введите карту. Можно использовать кнопку внутри формы.";
  }, 1500);
})();
