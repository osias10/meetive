import { contextBridge, ipcRenderer } from "electron";
import type { MeetingDesktopBridge, AppEvent } from "../shared/contracts.ts";
const invoke = (method: string, ...args: unknown[]) =>
  ipcRenderer.invoke("meetive", method, args);
const bridge: MeetingDesktopBridge = {
  getState: () => invoke("getState"),
  getMeeting: (id) => invoke("getMeeting", id),
  viewMeeting: (id) => invoke("viewMeeting", id),
  createMeeting: (input) => invoke("createMeeting", input),
  startCapture: (id) => invoke("startCapture", id),
  appendPcm: (id, pcm) => invoke("appendPcm", id, pcm),
  stopCapture: (id, reason) => invoke("stopCapture", id, reason),
  pauseCapture: (id) => invoke("pauseCapture", id),
  finishCapture: (id) => invoke("finishCapture", id),
  startImport: (id) => invoke("startImport", id),
  importPcm: (id, pcm) => invoke("importPcm", id, pcm),
  finishImport: (id) => invoke("finishImport", id),
  cancelImport: (id) => invoke("cancelImport", id),
  editSegment: (...args) => invoke("editSegment", ...args),
  editItem: (...args) => invoke("editItem", ...args),
  requestSummary: (...args) => invoke("requestSummary", ...args),
  approveMeeting: (...args) => invoke("approveMeeting", ...args),
  cancelProcessing: (id) => invoke("cancelProcessing", id),
  retryMeeting: (id) => invoke("retryMeeting", id),
  getAudioClip: (...args) => invoke("getAudioClip", ...args),
  saveSettings: (input) => invoke("saveSettings", input),
  chooseDirectory: () => invoke("chooseDirectory"),
  testConnection: () => invoke("testConnection"),
  listSummaryModels: () => invoke("listSummaryModels"),
  testSummaryConnection: () => invoke("testSummaryConnection"),
  testWhisperConnection: () => invoke("testWhisperConnection"),
  downloadModel: (id) => invoke("downloadModel", id),
  importModel: (id) => invoke("importModel", id),
  selectModel: (id) => invoke("selectModel", id),
  setLocalCompute: (preference) => invoke("setLocalCompute", preference),
  refreshLocalDevices: () => invoke("refreshLocalDevices"),
  diagnoseLocalModel: () => invoke("diagnoseLocalModel"),
  exportMeeting: (...args) => invoke("exportMeeting", ...args),
  importMeeting: () => invoke("importMeeting"),
  copyMeeting: (...args) => invoke("copyMeeting", ...args),
  exportMinutesPdf: (...args) => invoke("exportMinutesPdf", ...args),
  printMinutes: (...args) => invoke("printMinutes", ...args),
  getMinutesHistory: (id) => invoke("getMinutesHistory", id),
  getMinutesVersion: (...args) => invoke("getMinutesVersion", ...args),
  openMeetingFolder: (id) => invoke("openMeetingFolder", id),
  deleteMeeting: (id) => invoke("deleteMeeting", id),
  onEvent: (callback) => {
    const listener = (_event: unknown, value: AppEvent) => callback(value);
    ipcRenderer.on("meetive-event", listener);
    return () => ipcRenderer.removeListener("meetive-event", listener);
  },
};
contextBridge.exposeInMainWorld("meetive", bridge);
