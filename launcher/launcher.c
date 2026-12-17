// ArchCompare.exe - tiny native launcher. Starts the local engine
// (runtime\node.exe app\server.js) without a console window.
#define WIN32_LEAN_AND_MEAN
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <shlwapi.h>
#include <wchar.h>

static void fail(const wchar_t *msg) {
  MessageBoxW(NULL, msg, L"ArchCompare", MB_OK | MB_ICONERROR);
}

int WINAPI wWinMain(HINSTANCE h, HINSTANCE p, LPWSTR args, int show) {
  wchar_t dir[MAX_PATH * 2], node[MAX_PATH * 2], server[MAX_PATH * 2], appdir[MAX_PATH * 2], cmd[MAX_PATH * 6];
  if (!GetModuleFileNameW(NULL, dir, MAX_PATH * 2)) { fail(L"Cannot locate the program folder."); return 1; }
  PathRemoveFileSpecW(dir);
  // Build paths with plain string copies (no printf formatting involved).
  lstrcpyW(node, dir);   lstrcatW(node, L"\\runtime\\node.exe");
  lstrcpyW(server, dir); lstrcatW(server, L"\\app\\server.js");
  lstrcpyW(appdir, dir); lstrcatW(appdir, L"\\app");
  if (GetFileAttributesW(node) == INVALID_FILE_ATTRIBUTES || GetFileAttributesW(server) == INVALID_FILE_ATTRIBUTES) {
    fail(L"ArchCompare is incomplete: the 'runtime' or 'app' folder is missing.\n\nPlease extract the whole ZIP file (right-click > Extract All) and run ArchCompare.exe from the extracted folder.");
    return 1;
  }
  lstrcpyW(cmd, L"\"");
  lstrcatW(cmd, node);
  lstrcatW(cmd, L"\" --max-old-space-size=4096 \"");
  lstrcatW(cmd, server);
  lstrcatW(cmd, L"\"");
  if (args && *args) { lstrcatW(cmd, L" "); lstrcatW(cmd, args); }
  STARTUPINFOW si; PROCESS_INFORMATION pi;
  ZeroMemory(&si, sizeof si); si.cb = sizeof si;
  ZeroMemory(&pi, sizeof pi);
  if (!CreateProcessW(NULL, cmd, NULL, NULL, FALSE, CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP, NULL, appdir, &si, &pi)) {
    wchar_t m[512];
    swprintf(m, 512, L"Could not start the ArchCompare engine (error %lu).\n\nIf your antivirus blocked it, allow the ArchCompare folder and try again.", GetLastError());
    fail(m);
    return 1;
  }
  // If the engine dies immediately, tell the user where the log is.
  if (WaitForSingleObject(pi.hProcess, 6000) == WAIT_OBJECT_0) {
    DWORD code = 0; GetExitCodeProcess(pi.hProcess, &code);
    if (code != 0) {
      wchar_t m[1024];
      swprintf(m, 1024, L"The ArchCompare engine stopped unexpectedly (code %lu).\n\nPlease run 'Troubleshooting\\Start with console.cmd' in the ArchCompare folder to see what went wrong:\n%ls", code, dir);
      fail(m);
    }
  }
  CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
  return 0;
}
