import AppKit
import Foundation
import SwiftUI
import WebKit

@MainActor
final class AgentModel: ObservableObject {
    @Published var serverURL = "https://zhanhui.cloud/baijiahao/"
    @Published var workbenchURL: URL? = URL(string: "https://zhanhui.cloud/baijiahao/")
    @Published var configuredURL: URL?
    @Published var workbenchError = ""
    @Published var deviceToken = ""
    @Published var status = "尚未启动"
    @Published var details = "等待连接"
    @Published var egoStatus = "正在检查"
    @Published var running = false
    @Published var busy = false
    @Published var events: [String] = []

    private var process: Process?
    private var outputPipe: Pipe?
    private var buffer = ""

    private struct SavedAddress: Decodable { let url: String }

    init() {
        let directory = URL(fileURLWithPath: NSHomeDirectory(), isDirectory: true).appendingPathComponent(".baijiahao-autopush", isDirectory: true)
        let file = directory.appendingPathComponent("device.json")
        let manager = FileManager.default
        guard let directoryInfo = try? manager.attributesOfItem(atPath: directory.path),
              directoryInfo[.type] as? FileAttributeType == .typeDirectory,
              let directoryMode = directoryInfo[.posixPermissions] as? NSNumber, directoryMode.intValue & 0o077 == 0,
              let fileInfo = try? manager.attributesOfItem(atPath: file.path),
              fileInfo[.type] as? FileAttributeType == .typeRegular,
              let fileMode = fileInfo[.posixPermissions] as? NSNumber, fileMode.intValue & 0o077 == 0,
              let fileSize = fileInfo[.size] as? NSNumber, fileSize.intValue <= 8192,
              let data = try? Data(contentsOf: file),
              let saved = try? JSONDecoder().decode(SavedAddress.self, from: data),
              let url = canonicalServiceURL(saved.url) else { return }
        serverURL = url.absoluteString
        workbenchURL = url
        configuredURL = url
        details = "已读取本机设备配置，可以启动执行器。"
    }

    private var agentURL: URL {
        if let root = ProcessInfo.processInfo.environment["BAIJIAHAO_PROJECT_ROOT"], !root.isEmpty {
            return URL(fileURLWithPath: root).appendingPathComponent("local-agent/agent.mjs")
        }
        return Bundle.main.resourceURL!.appendingPathComponent("project/local-agent/agent.mjs")
    }

    private func command(_ mode: String) -> Process {
        let child = Process()
        child.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        child.arguments = ["node", agentURL.path, mode] + (mode == "configure" ? ["--stdin-json"] : [])
        var environment = ProcessInfo.processInfo.environment
        environment["PATH"] = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", NSHomeDirectory() + "/.local/bin", environment["PATH"] ?? ""].joined(separator: ":")
        child.environment = environment
        return child
    }

    func refreshEgo() {
        let home = NSHomeDirectory()
        let candidates = [home + "/.local/bin/ego-browser", "/usr/local/bin/ego-browser", "/opt/homebrew/bin/ego-browser"]
        egoStatus = candidates.contains(where: { FileManager.default.isExecutableFile(atPath: $0) }) ? "已安装" : "未检测到"
    }

    func configure(pairingToken: String? = nil, origin: URL? = nil, completion: ((Bool, String) -> Void)? = nil) {
        guard let url = canonicalServiceURL(origin?.absoluteString ?? serverURL) else {
            status = "服务地址无效"; details = "请输入 HTTPS 地址，或本机 HTTP 地址。"; completion?(false, details); return
        }
        let trimmedURL = url.absoluteString
        let token = (pairingToken ?? deviceToken).trimmingCharacters(in: .whitespacesAndNewlines)
        guard token.range(of: "^[A-Za-z0-9_-]{32,256}$", options: .regularExpression) != nil else {
            status = "设备令牌无效"; details = "请在工作台重新创建设备。"; completion?(false, details); return
        }
        guard !running, !busy else { completion?(false, "请先停止本机执行器。"); return }
        guard FileManager.default.fileExists(atPath: agentURL.path) else { status = "执行器缺失"; details = "请重新安装客户端。"; completion?(false, details); return }
        busy = true
        let child = command("configure")
        let input = Pipe(), output = Pipe()
        child.standardInput = input
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        do {
            try child.run()
            let payload = try JSONSerialization.data(withJSONObject: ["url": trimmedURL, "token": token])
            input.fileHandleForWriting.write(payload)
            input.fileHandleForWriting.closeFile()
            deviceToken = ""
            UserDefaults.standard.set(trimmedURL, forKey: "serverURL")
            DispatchQueue.global(qos: .userInitiated).async {
                let data = output.fileHandleForReading.readDataToEndOfFile()
                child.waitUntilExit()
                let ok = child.terminationStatus == 0
                let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                DispatchQueue.main.async {
                    self.busy = false
                    self.status = ok ? "设备已配置" : "配置失败"
                    self.details = (result?["message"] as? String) ?? (ok ? "可以启动本地执行器。" : "请核对地址和设备令牌。")
                    if ok {
                        self.serverURL = trimmedURL
                        self.configuredURL = url
                        if self.workbenchURL != url { self.connectWorkbench() }
                    }
                    completion?(ok, self.details)
                }
            }
        } catch {
            busy = false; deviceToken = ""; status = "无法启动执行器"; details = "请确认已安装 Node.js 20 或更高版本。"
            completion?(false, details)
        }
    }

    func start() {
        guard process == nil, !busy else { return }
        guard let configured = configuredURL, let active = workbenchURL, configured == active else {
            status = "需要设备配对"; details = "请在当前工作台创建设备并连接本机。"; return
        }
        guard FileManager.default.fileExists(atPath: agentURL.path) else { status = "执行器缺失"; details = "请重新安装客户端。"; return }
        refreshEgo()
        guard egoStatus == "已安装" else { status = "未检测到 ego lite"; details = "请先安装并打开 ego lite。"; return }
        let child = command("run"), output = Pipe()
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        child.standardInput = FileHandle.nullDevice
        buffer = ""
        output.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let text = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor in self?.consume(text) }
        }
        child.terminationHandler = { [weak self] child in
            Task { @MainActor in
                guard let self else { return }
                self.outputPipe?.fileHandleForReading.readabilityHandler = nil
                self.process = nil; self.outputPipe = nil; self.running = false
                if child.terminationStatus != 0 { self.status = "执行器已停止"; self.details = "请检查本机环境并重新启动。" }
                else { self.status = "已停止" }
            }
        }
        do {
            try child.run(); process = child; outputPipe = output; running = true
            status = "正在连接"; details = "正在启动本地执行器。"
        } catch {
            output.fileHandleForReading.readabilityHandler = nil
            status = "无法启动执行器"; details = "请确认已安装 Node.js 20 或更高版本。"
        }
    }

    func identify() {
        guard process == nil, !busy else { return }
        guard let configured = configuredURL, let active = workbenchURL, configured == active else {
            status = "需要设备配对"; details = "请在当前工作台创建设备并连接本机。"; return
        }
        guard FileManager.default.fileExists(atPath: agentURL.path) else { status = "执行器缺失"; details = "请重新安装客户端。"; return }
        busy = true; status = "正在核验账号"; details = "正在读取本机已登录的百家号身份。"
        let child = command("identify"), output = Pipe()
        child.standardInput = FileHandle.nullDevice
        child.standardOutput = output
        child.standardError = FileHandle.nullDevice
        do {
            try child.run()
            DispatchQueue.global(qos: .userInitiated).async {
                let data = output.fileHandleForReading.readDataToEndOfFile()
                child.waitUntilExit()
                let result = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                DispatchQueue.main.async {
                    self.busy = false
                    self.status = child.terminationStatus == 0 ? "账号待确认" : "账号核验失败"
                    self.details = (result?["message"] as? String) ?? "请检查浏览器登录状态。"
                }
            }
        } catch {
            busy = false; status = "无法启动执行器"; details = "请确认已安装 Node.js 20 或更高版本。"
        }
    }

    private func consume(_ text: String) {
        buffer += text
        while let newline = buffer.firstIndex(of: "\n") {
            let line = String(buffer[..<newline]); buffer.removeSubrange(...newline)
            guard let data = line.data(using: .utf8),
                  let event = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                  let state = event["state"] as? String else { continue }
            let names = ["starting": "正在连接", "connected": "已连接", "idle": "等待任务", "paused": "自动发布未启用", "running": "正在执行", "preparing": "正在准备", "identity_required": "账号身份待验证", "identity_verification_unavailable": "账号身份待验证", "browser_unavailable": "浏览器不可用", "offline": "服务离线", "device_revoked": "设备已撤销", "unknown": "结果待核实", "confirmed": "平台已确认提交", "failed": "准备失败", "stopped": "已停止", "error": "执行异常"]
            status = names[state] ?? state
            details = (event["message"] as? String) ?? ""
            events.insert("\(Date.now.formatted(date: .omitted, time: .shortened))  \(status)", at: 0)
            if events.count > 20 { events.removeLast() }
        }
    }

    func stop() {
        guard let process, process.isRunning else { return }
        status = "正在停止"; details = "等待当前操作结束。"
        process.terminate()
    }

    func openWorkstation() {
        connectWorkbench()
    }

    func connectWorkbench() {
        guard let url = canonicalServiceURL(serverURL) else {
            workbenchError = "请输入 HTTPS 服务地址，或本机 HTTP 地址。"
            return
        }
        if (running || busy), let current = workbenchURL, url != current {
            workbenchError = "切换服务前请先停止本机执行器。"
            return
        }
        workbenchError = ""
        serverURL = url.absoluteString
        workbenchURL = url
    }

    func openEgoDownload() {
        if let url = URL(string: "https://lite.ego.app/") { NSWorkspace.shared.open(url) }
    }

    func openEgo() {
        guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.citrolabs.ego.lite") else {
            details = "未找到 ego lite 应用，请先安装。"
            return
        }
        NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, _ in }
    }
}

private func sameOrigin(_ left: URL, _ right: URL) -> Bool {
    func port(_ url: URL) -> Int { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }
    return left.scheme?.lowercased() == right.scheme?.lowercased()
        && left.host?.lowercased() == right.host?.lowercased() && port(left) == port(right)
}

private func safePath(_ path: String) -> Bool {
    let lower = path.lowercased()
    guard !lower.contains("%2e"), !lower.contains("%2f"), !lower.contains("%5c"),
          !lower.contains("%25"), !path.contains("\\") else { return false }
    return !path.split(separator: "/", omittingEmptySubsequences: false).contains { $0 == "." || $0 == ".." }
}

private func canonicalServiceURL(_ value: String) -> URL? {
    guard var parts = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
          let scheme = parts.scheme?.lowercased(), let host = parts.host?.lowercased(), !host.isEmpty,
          scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)),
          parts.user == nil, parts.password == nil, parts.query == nil, parts.fragment == nil,
          safePath(parts.percentEncodedPath) else { return nil }
    parts.scheme = scheme
    parts.host = host
    if (scheme == "https" && parts.port == 443) || (scheme == "http" && parts.port == 80) { parts.port = nil }
    let path = parts.percentEncodedPath
    parts.percentEncodedPath = path.isEmpty ? "/" : (path.hasSuffix("/") ? path : path + "/")
    return parts.url
}

private func allowedWorkbenchURL(_ url: URL, base: URL) -> Bool {
    guard sameOrigin(url, base), url.user == nil, url.password == nil,
          let parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
          let baseParts = URLComponents(url: base, resolvingAgainstBaseURL: false),
          safePath(parts.percentEncodedPath) else { return false }
    return parts.percentEncodedPath.hasPrefix(baseParts.percentEncodedPath)
}

struct Workbench: NSViewRepresentable {
    @ObservedObject var model: AgentModel
    var reload: Int

    func makeCoordinator() -> Coordinator { Coordinator(model: model) }

    func makeNSView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(context.coordinator, name: "localAgent")
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        view.uiDelegate = context.coordinator
        context.coordinator.webView = view
        return view
    }

    func updateNSView(_ view: WKWebView, context: Context) {
        guard let target = model.workbenchURL else { return }
        if context.coordinator.loadedURL != target {
            context.coordinator.loadedURL = target
            context.coordinator.loadedReload = reload
            view.load(URLRequest(url: target))
        } else if context.coordinator.loadedReload != reload {
            context.coordinator.loadedReload = reload
            if view.url == nil { view.load(URLRequest(url: target)) } else { view.reload() }
        }
    }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let model: AgentModel
        weak var webView: WKWebView?
        var loadedURL: URL?
        var loadedReload = 0

        init(model: AgentModel) { self.model = model }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let target = action.request.url, let allowed = model.workbenchURL else {
                decisionHandler(.cancel); return
            }
            if allowedWorkbenchURL(target, base: allowed) { decisionHandler(.allow); return }
            if action.navigationType == .linkActivated, ["https", "http"].contains(target.scheme?.lowercased() ?? "") {
                NSWorkspace.shared.open(target)
            }
            decisionHandler(.cancel)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            if (error as NSError).code == NSURLErrorCancelled { return }
            model.workbenchError = "无法连接工作台，请检查服务地址和网络。"
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { model.workbenchError = "" }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            guard action.targetFrame == nil, let url = action.request.url, let allowed = model.workbenchURL else { return nil }
            if allowedWorkbenchURL(url, base: allowed) { webView.load(action.request) }
            else if action.navigationType == .linkActivated, ["https", "http"].contains(url.scheme?.lowercased() ?? "") {
                NSWorkspace.shared.open(url)
            }
            return nil
        }

        func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
            let alert = NSAlert(); alert.messageText = message; alert.addButton(withTitle: "确定")
            if let window = webView.window { alert.beginSheetModal(for: window) { _ in completionHandler() } }
            else { completionHandler() }
        }

        func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
            let alert = NSAlert(); alert.messageText = message
            alert.addButton(withTitle: "确定"); alert.addButton(withTitle: "取消")
            if let window = webView.window { alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) } }
            else { completionHandler(false) }
        }

        func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                     initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
            let panel = NSOpenPanel(); panel.allowsMultipleSelection = parameters.allowsMultipleSelection
            panel.canChooseDirectories = parameters.allowsDirectories; panel.canChooseFiles = !parameters.allowsDirectories
            if let window = webView.window { panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) } }
            else { completionHandler(nil) }
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "localAgent", message.frameInfo.isMainFrame,
                  let target = model.workbenchURL, let current = webView?.url, allowedWorkbenchURL(current, base: target),
                  let frameURL = message.frameInfo.request.url, allowedWorkbenchURL(frameURL, base: target),
                  let body = message.body as? [String: Any], body["type"] as? String == "device_pair",
                  let token = body["token"] as? String else { return }
            let origin = message.frameInfo.securityOrigin
            let expectedPort = target.port ?? (target.scheme?.lowercased() == "https" ? 443 : 80)
            guard origin.protocol.lowercased() == target.scheme?.lowercased(),
                  origin.host.lowercased() == target.host?.lowercased(),
                  origin.port == expectedPort else { return }
            model.configure(pairingToken: token, origin: target) { [weak self] ok, text in
                guard let self, let view = self.webView, let currentURL = view.url,
                      let allowedURL = self.model.workbenchURL, allowedURL == target,
                      allowedWorkbenchURL(currentURL, base: allowedURL),
                      let data = try? JSONSerialization.data(withJSONObject: ["ok": ok, "message": text]),
                      let detail = String(data: data, encoding: .utf8) else { return }
                view.evaluateJavaScript("window.dispatchEvent(new CustomEvent('localAgentPairResult', {detail: \(detail)}))", completionHandler: nil)
            }
        }
    }
}

struct ContentView: View {
    @StateObject private var model = AgentModel()
    @State private var showConnection = false
    @State private var reload = 0

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                Image(systemName: "doc.text.fill").foregroundStyle(.teal)
                Text("百家号内容工作台").font(.headline)
                Spacer()
                Circle().fill(model.running ? Color.green : Color.gray).frame(width: 7, height: 7)
                Text(model.status).font(.callout).foregroundStyle(.secondary).lineLimit(1)
                Button { reload += 1 } label: { Image(systemName: "arrow.clockwise") }.help("刷新工作台")
                Button { showConnection = true } label: { Image(systemName: "gearshape") }.help("本机连接设置")
            }.padding(.horizontal, 18).padding(.vertical, 10)
            Divider()
            if model.workbenchURL == nil {
                VStack(spacing: 14) {
                    Image(systemName: "desktopcomputer").font(.system(size: 30)).foregroundStyle(.teal)
                    Text("连接工作台").font(.title2.weight(.semibold))
                    Text("设置服务地址后，在应用中管理文章和发布任务。").foregroundStyle(.secondary)
                    Button("设置连接") { showConnection = true }.buttonStyle(.borderedProminent).tint(.teal)
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                VStack(spacing: 0) {
                    if !model.workbenchError.isEmpty {
                        HStack { Image(systemName: "exclamationmark.triangle"); Text(model.workbenchError); Spacer(); Button("连接设置") { showConnection = true } }
                            .font(.callout).padding(10).background(Color.orange.opacity(0.13))
                    }
                    Workbench(model: model, reload: reload)
                }
            }
        }
        .frame(minWidth: 720, minHeight: 560)
        .sheet(isPresented: $showConnection) {
            ConnectionSettings(model: model).frame(width: 560, height: 580)
        }
        .onAppear { model.refreshEgo() }
        .onDisappear { model.stop() }
    }
}

struct ConnectionSettings: View {
    @ObservedObject var model: AgentModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("本机连接").font(.title2.weight(.semibold)); Spacer()
                Button { dismiss() } label: { Image(systemName: "xmark") }.help("关闭")
            }
            HStack {
                Circle().fill(model.running ? Color.green : Color.gray).frame(width: 7, height: 7)
                Text(model.status).fontWeight(.medium); Spacer()
                Button(model.running ? "停止" : "启动") { model.running ? model.stop() : model.start() }
                    .buttonStyle(.borderedProminent).tint(model.running ? .gray : .teal).disabled(model.busy)
            }
            Text(model.details).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            HStack {
                Text("ego lite"); Spacer(); Text(model.egoStatus).foregroundStyle(.secondary)
                Button("重新检测") { model.refreshEgo() }
                if model.egoStatus == "已安装" { Button("打开") { model.openEgo() } }
                if model.egoStatus == "未检测到" { Button("下载") { model.openEgoDownload() } }
            }
            Divider()
            Text("服务地址").fontWeight(.medium)
            HStack {
                TextField("https://example.com", text: $model.serverURL).textFieldStyle(.roundedBorder).disabled(model.running || model.busy)
                Button("连接") { model.connectWorkbench(); if model.workbenchError.isEmpty { dismiss() } }.disabled(model.busy || model.running)
            }
            if !model.workbenchError.isEmpty { Text(model.workbenchError).font(.caption).foregroundStyle(.red) }
            Text("设备令牌").fontWeight(.medium)
            SecureField("输入工作台生成的设备令牌", text: $model.deviceToken).textFieldStyle(.roundedBorder).disabled(model.running || model.busy)
            HStack {
                Button("保存设备配置") { model.configure() }.disabled(model.running || model.busy)
                Button("核验登录身份") { model.identify() }.disabled(model.running || model.busy)
            }
            Text("自动发布尚未开放。电脑需保持开机联网并运行 ego lite。")
                .font(.caption).foregroundStyle(.secondary)
            Divider()
            HStack { Text("本机活动").font(.headline); Spacer(); Text("最近 20 条").font(.caption).foregroundStyle(.secondary) }
            ScrollView {
                if model.events.isEmpty { Text("暂无活动").foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading) }
                else { ForEach(Array(model.events.enumerated()), id: \.offset) { _, event in
                    Text(event).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
                } }
            }
            Spacer(minLength: 0)
        }.padding(22).onAppear { model.refreshEgo() }
    }
}

@main
struct BaijiahaoDesktopApp: App {
    var body: some Scene {
        WindowGroup("百家号内容工作台") { ContentView() }
            .defaultSize(width: 1200, height: 800)
    }
}
