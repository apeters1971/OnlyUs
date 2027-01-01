import Foundation
import Combine

@MainActor
final class ServerStore: ObservableObject {
    private static let key = "onlyus.native.serverURL"

    @Published var serverURL: URL?
    @Published var showServerSheet: Bool = false
    @Published var reloadToken: UUID = UUID()

    init() {
        if let saved = UserDefaults.standard.string(forKey: Self.key),
           let url = Self.normalize(saved) {
            self.serverURL = url
        } else if let bundled = Bundle.main.object(forInfoDictionaryKey: "OnlyUsDefaultServerURL") as? String,
                  !bundled.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  let url = Self.normalize(bundled) {
            self.serverURL = url
        }
    }

    var savedString: String {
        serverURL?.absoluteString ?? ""
    }

    @discardableResult
    func save(_ raw: String) -> Bool {
        guard let url = Self.normalize(raw) else { return false }
        UserDefaults.standard.set(url.absoluteString, forKey: Self.key)
        self.serverURL = url
        self.showServerSheet = false
        self.reloadToken = UUID()
        return true
    }

    func reload() {
        reloadToken = UUID()
    }

    func openServerSettings() {
        showServerSheet = true
    }

    static func normalize(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }
        if !s.contains("://") {
            let isLocal = s.hasPrefix("localhost") || s.hasPrefix("127.0.0.1")
            s = (isLocal ? "http://" : "https://") + s
        }
        guard var comps = URLComponents(string: s),
              let scheme = comps.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              let host = comps.host, !host.isEmpty else {
            return nil
        }
        if comps.path == "/" {
            comps.path = ""
        }
        return comps.url
    }
}
