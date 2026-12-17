// SparkBar: menu bar monitor for sparkDash. Reads the local sparkDash REST API
// (/api/sparks and /api/sparks/:id/metrics) every 2 s; all collection stays in the server.
// Build: macos/build.sh   Override URL: defaults write local.sparkdash.SparkBar baseURL http://host:5555
import SwiftUI

// MARK: - API shapes (only the fields shown; everything optional so schema drift never crashes)

struct SparkList: Decodable { let sparks: [SparkRef] }
struct SparkRef: Decodable { let id: String }

struct Snapshot: Decodable, Identifiable {
    let id: String
    let name: String
    let online: Bool?
    let metrics: Metrics?
}
struct Metrics: Decodable {
    let gpu: GPU?; let cpu: CPU?; let unifiedMemory: UMem?; let llm: [LLM]?
}
struct GPU: Decodable {
    let usage: Double?; let temperature: Double?; let power: Power?
    struct Power: Decodable { let draw: Double?; let systemDraw: Double? }
}
struct CPU: Decodable { let usage: Double?; let temperature: Double? }
struct UMem: Decodable { let used: Double?; let total: Double?; let percentage: Double?; let oomRisk: String? }
struct LLM: Decodable {
    let available: Bool?; let backend: String?; let modelId: String?
    let generationTps: Double?; let prefillTps: Double?
}

// MARK: - Poller

@MainActor final class Store: ObservableObject {
    @Published var sparks: [Snapshot] = []
    @Published var error: String?

    let base = UserDefaults.standard.string(forKey: "baseURL") ?? "http://127.0.0.1:5555"

    init() {
        Task { while true { await poll(); try? await Task.sleep(for: .seconds(2)) } }
    }

    func poll() async {
        do {
            let list: SparkList = try await get("/api/sparks")
            var out: [Snapshot] = []
            for ref in list.sparks { out.append(try await get("/api/sparks/\(ref.id)/metrics")) }
            sparks = out; error = nil
        } catch {
            self.error = "sparkDash unreachable at \(base)"
        }
    }

    private func get<T: Decodable>(_ path: String) async throws -> T {
        var req = URLRequest(url: URL(string: base + path)!)
        req.timeoutInterval = 3
        let (data, _) = try await URLSession.shared.data(for: req)
        return try JSONDecoder().decode(T.self, from: data)
    }
}

// MARK: - UI

@main struct SparkBar: App {
    @StateObject private var store = Store()

    var body: some Scene {
        MenuBarExtra {
            Panel(store: store)
        } label: {
            Text(barTitle)
        }
        .menuBarExtraStyle(.window)
    }

    // "⚡ 96·12%" = GPU% per Spark, in tab order; ⚠ when unreachable or a Spark is offline.
    var barTitle: String {
        if store.error != nil { return "⚡ ⚠" }
        if store.sparks.isEmpty { return "⚡ …" }
        return "⚡ " + store.sparks.map { s in
            s.online == true ? "\(Int(s.metrics?.gpu?.usage ?? 0))" : "✕"
        }.joined(separator: "·") + "%"
    }
}

struct Panel: View {
    @ObservedObject var store: Store

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let err = store.error {
                Label(err, systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            }
            ForEach(store.sparks) { SparkCard(s: $0) }
            Divider()
            HStack {
                Button("Open sparkDash") { NSWorkspace.shared.open(URL(string: store.base)!) }
                Spacer()
                Button("Quit") { NSApp.terminate(nil) }
            }
        }
        .padding(14)
        .frame(width: 320)
    }
}

struct SparkCard: View {
    let s: Snapshot

    var body: some View {
        let m = s.metrics
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Circle().fill(s.online == true ? .green : .red).frame(width: 8, height: 8)
                Text(s.name).font(.headline)
                Spacer()
                if let w = m?.gpu?.power?.systemDraw ?? m?.gpu?.power?.draw {
                    Text("\(Int(w)) W").monospacedDigit().foregroundStyle(.secondary)
                }
            }
            if s.online == true {
                Meter(label: "GPU", pct: m?.gpu?.usage, detail: temp(m?.gpu?.temperature))
                Meter(label: "CPU", pct: m?.cpu?.usage, detail: temp(m?.cpu?.temperature))
                Meter(label: "Mem", pct: m?.unifiedMemory?.percentage,
                      detail: gb(m?.unifiedMemory?.used, m?.unifiedMemory?.total),
                      warn: m?.unifiedMemory?.oomRisk == "high")
                ForEach(Array((m?.llm ?? []).enumerated()), id: \.offset) { _, l in
                    if l.available == true {
                        HStack {
                            Text(l.modelId ?? l.backend ?? "LLM").lineLimit(1).truncationMode(.middle)
                            Spacer()
                            Text("\(Int(l.generationTps ?? 0)) tok/s").monospacedDigit()
                        }
                        .font(.caption).foregroundStyle(.secondary)
                    }
                }
            } else {
                Text("offline").font(.caption).foregroundStyle(.secondary)
            }
        }
    }

    func temp(_ c: Double?) -> String { c.map { "\(Int($0))°C" } ?? "" }
    func gb(_ used: Double?, _ total: Double?) -> String {
        guard let u = used, let t = total else { return "" }
        return String(format: "%.0f/%.0f GB", u / 1024, t / 1024)   // API reports MiB
    }
}

struct Meter: View {
    let label: String; let pct: Double?; var detail = ""; var warn = false

    var body: some View {
        let p = pct ?? 0
        HStack(spacing: 8) {
            Text(label).frame(width: 34, alignment: .leading)
            ProgressView(value: min(max(p, 0), 100), total: 100)
                .tint(warn || p >= 90 ? .red : p >= 70 ? .orange : .accentColor)
            Text("\(Int(p))%").monospacedDigit().frame(width: 36, alignment: .trailing)
            Text(detail).monospacedDigit().foregroundStyle(.secondary).frame(width: 72, alignment: .trailing)
        }
        .font(.caption)
    }
}
