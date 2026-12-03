import AppKit
import Foundation
import SwiftUI

@MainActor
final class AgentModel: ObservableObject {
    @Published var serverURL = ""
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
              let url = URL(string: saved.url), let host = url.host, !host.isEmpty,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(host)),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else { return }
        serverURL = saved.url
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

    func configure() {
        let trimmedURL = serverURL.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmedURL), let host = url.host, !host.isEmpty,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1", "::1"].contains(host)),
              url.user == nil, url.password == nil, url.query == nil, url.fragment == nil else {
            status = "服务地址无效"; details = "请输入 HTTPS 地址，或本机 HTTP 地址。"; return
        }
        let token = deviceToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { status = "缺少设备令牌"; details = "请在工作台创建设备后输入令牌。"; return }
        guard FileManager.default.fileExists(atPath: agentURL.path) else { status = "执行器缺失"; details = "请重新安装客户端。"; return }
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
                }
            }
        } catch {
            busy = false; deviceToken = ""; status = "无法启动执行器"; details = "请确认已安装 Node.js 20 或更高版本。"
        }
    }

    func start() {
        guard process == nil, !busy else { return }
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
        guard let url = URL(string: serverURL), ["https", "http"].contains(url.scheme ?? "") else { return }
        NSWorkspace.shared.open(url)
    }

    func openEgoDownload() {
        if let url = URL(string: "https://lite.ego.app/") { NSWorkspace.shared.open(url) }
    }
}

struct ContentView: View {
    @StateObject private var model = AgentModel()

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center) {
                Image(systemName: "doc.text.fill").font(.system(size: 21)).foregroundStyle(.teal)
                VStack(alignment: .leading, spacing: 2) {
                    Text("百家号内容工作台").font(.headline)
                    Text("本机发布客户端").font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                Circle().fill(model.running ? Color.green : Color.gray).frame(width: 8, height: 8)
                Text(model.status).font(.callout).foregroundStyle(.secondary)
            }.padding(22)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    HStack(alignment: .top) {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("设备连接").font(.title2.weight(.semibold))
                            Text(model.details).foregroundStyle(.secondary).font(.callout)
                        }
                        Spacer()
                        Button(model.running ? "停止" : "启动") { model.running ? model.stop() : model.start() }
                            .buttonStyle(.borderedProminent).tint(model.running ? .gray : .teal).disabled(model.busy)
                    }
                    Text("自动发布尚未开放。发布需要本机开机联网、运行 ego lite 并完成账号身份确认。")
                        .font(.caption).foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 12) {
                        HStack { Text("ego lite").fontWeight(.medium); Spacer(); Text(model.egoStatus).foregroundStyle(.secondary); Button("重新检测") { model.refreshEgo() } }
                        if model.egoStatus == "未检测到" { Button("打开官方下载页面") { model.openEgoDownload() } }
                        Divider()
                        Text("服务地址").fontWeight(.medium)
                        TextField("https://example.com", text: $model.serverURL).textFieldStyle(.roundedBorder).disabled(model.running || model.busy)
                        Text("设备令牌").fontWeight(.medium)
                        SecureField("输入工作台生成的一次性显示令牌", text: $model.deviceToken).textFieldStyle(.roundedBorder).disabled(model.running || model.busy)
                        HStack {
                            Button("保存设备配置") { model.configure() }.disabled(model.running || model.busy)
                            Button("核验登录身份") { model.identify() }.disabled(model.running || model.busy)
                            Spacer()
                            Button("打开工作台") { model.openWorkstation() }.disabled(model.serverURL.isEmpty)
                        }
                    }
                    Divider()
                    HStack { Text("本机活动").font(.headline); Spacer(); Text("最近 20 条").font(.caption).foregroundStyle(.secondary) }
                    if model.events.isEmpty {
                        Text("暂无活动").foregroundStyle(.secondary).frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 10)
                    } else {
                        ForEach(Array(model.events.enumerated()), id: \.offset) { _, event in
                            Text(event).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }.padding(22)
            }
        }
        .frame(minWidth: 560, minHeight: 560)
        .onAppear { model.refreshEgo() }
        .onDisappear { model.stop() }
    }
}

@main
struct BaijiahaoDesktopApp: App {
    var body: some Scene {
        WindowGroup("百家号内容工作台") { ContentView() }
            .defaultSize(width: 660, height: 720)
    }
}
