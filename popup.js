const saveButton = document.querySelector("#saveButton");
const progress = document.querySelector("#progress");
const statusBox = document.querySelector(".status");
const statusTitle = document.querySelector("#statusTitle");
const statusDetail = document.querySelector("#statusDetail");
const pageHost = document.querySelector("#pageHost");
const modeInputs = [...document.querySelectorAll("input[name='mode']")];

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

function setStatus(title, detail, value = 0, warning = false) {
  statusTitle.textContent = title;
  statusDetail.textContent = detail;
  progress.value = value;
  statusBox.classList.toggle("warning", warning);
}

function currentMode() {
  return document.querySelector("input[name='mode']:checked").value;
}

function options() {
  return {
    includeScripts: document.querySelector("#includeScripts").checked,
    includeMedia: document.querySelector("#includeMedia").checked,
    preserveForms: document.querySelector("#preserveForms").checked
  };
}

modeInputs.forEach((input) => {
  input.addEventListener("change", () => {
    document.querySelectorAll(".option").forEach((label) => {
      label.classList.toggle("selected", label.contains(document.querySelector("input[name='mode']:checked")));
    });
  });
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "CAPTURE_PROGRESS") return;
  setStatus(message.title, message.detail, message.progress ?? 0, Boolean(message.warning));
});

saveButton.addEventListener("click", async () => {
  saveButton.disabled = true;
  setStatus("Starting capture", "Reading the current tab and preparing resources.", 8);

  try {
    const tab = await getActiveTab();
    const response = await chrome.runtime.sendMessage({
      type: "SAVE_PAGE",
      tabId: tab.id,
      mode: currentMode(),
      options: options()
    });

    if (!response?.ok) {
      throw new Error(response?.error || "The page could not be saved.");
    }

    setStatus("Saved", response.message, 100);
  } catch (error) {
    setStatus("Capture failed", error.message, 0, true);
  } finally {
    saveButton.disabled = false;
  }
});

getActiveTab().then((tab) => {
  try {
    pageHost.textContent = new URL(tab.url).hostname || "Current tab";
  } catch {
    pageHost.textContent = "Current tab";
  }
});
