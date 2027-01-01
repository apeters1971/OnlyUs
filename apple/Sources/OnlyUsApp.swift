import SwiftUI
import WebKit

@main
struct OnlyUsApp: App {
    @StateObject private var store = ServerStore()

    var body: some Scene {
        WindowGroup("OnlyUs") {
            RootContainerView(store: store)
                .preferredColorScheme(.dark)
        }
        #if os(macOS)
        .defaultSize(width: 1180, height: 780)
        .commands {
            CommandGroup(replacing: .appSettings) {
                Button("Change Server…") {
                    store.openServerSettings()
                }
                .keyboardShortcut(",", modifiers: .command)

                Button("Reload OnlyUs") {
                    store.reload()
                }
                .keyboardShortcut("r", modifiers: .command)
            }
        }
        #endif
    }
}

private struct RootContainerView: View {
    @ObservedObject var store: ServerStore
    @StateObject private var webState = WebViewState()

    var body: some View {
        ZStack {
            Color(red: 0.04, green: 0.06, blue: 0.09)
                .ignoresSafeArea()

            if let url = store.serverURL {
                OnlyUsWebView(url: url, reloadToken: store.reloadToken, state: webState)
                    .id(url.absoluteString)
                    .ignoresSafeArea()

                if webState.isLoading {
                    VStack(spacing: 12) {
                        ProgressView()
                            .scaleEffect(1.1)
                        Text("Connecting to OnlyUs…")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    .padding(20)
                    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16))
                }

                if let err = webState.loadError {
                    ConnectionErrorOverlay(
                        serverURL: url.absoluteString,
                        errorMessage: err,
                        onRetry: { store.reload() },
                        onChangeServer: { store.openServerSettings() }
                    )
                }

                if let notice = webState.downloadNotice {
                    VStack {
                        Spacer()
                        Text(notice)
                            .font(.footnote.weight(.semibold))
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.bottom, 24)
                    }
                    .transition(.opacity)
                }
            } else {
                ServerSetupView(
                    initialValue: store.savedString,
                    canCancel: false,
                    onSave: { store.save($0) },
                    onCancel: {}
                )
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 520)
        #endif
        .sheet(isPresented: $store.showServerSheet) {
            ServerSetupView(
                initialValue: store.savedString,
                canCancel: store.serverURL != nil,
                onSave: { store.save($0) },
                onCancel: { store.showServerSheet = false }
            )
            #if os(macOS)
            .frame(minWidth: 420, minHeight: 300)
            #endif
        }
        .onOpenURL { incoming in
            if incoming.scheme?.lowercased() == "onlyus", incoming.host?.lowercased() == "settings" {
                store.openServerSettings()
            }
        }
    }
}

private struct ServerSetupView: View {
    @State private var inputText: String
    @State private var errorText: String? = nil
    let canCancel: Bool
    let onSave: (String) -> Bool
    let onCancel: () -> Void

    init(initialValue: String, canCancel: Bool, onSave: @escaping (String) -> Bool, onCancel: @escaping () -> Void) {
        self._inputText = State(initialValue: initialValue)
        self.canCancel = canCancel
        self.onSave = onSave
        self.onCancel = onCancel
    }

    var body: some View {
        VStack(spacing: 18) {
            Spacer(minLength: 10)
            ZStack {
                RoundedRectangle(cornerRadius: 22)
                    .fill(LinearGradient(
                        colors: [Color(red: 0.06, green: 0.72, blue: 0.51), Color(red: 0.02, green: 0.57, blue: 0.70)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ))
                    .frame(width: 72, height: 72)
                Image(systemName: "lock.shield.fill")
                    .font(.system(size: 32))
                    .foregroundStyle(.white)
            }

            VStack(spacing: 6) {
                Text("OnlyUs")
                    .font(.title.bold())
                Text("Enter your OnlyUs Controller server URL.\nYour messages & E2EE keys stay private in this app.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 340)
            }

            VStack(alignment: .leading, spacing: 8) {
                TextField("https://onlyus.example.com", text: $inputText)
                    .textFieldStyle(.roundedBorder)
                    #if os(iOS)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    #endif
                    .onSubmit(submit)

                if let err = errorText {
                    Text(err)
                        .font(.caption)
                        .foregroundStyle(.red)
                }
            }
            .frame(maxWidth: 360)

            HStack(spacing: 12) {
                if canCancel {
                    Button("Cancel", action: onCancel)
                        .buttonStyle(.bordered)
                }
                Button("Connect", action: submit)
                    .buttonStyle(.borderedProminent)
                    .tint(Color(red: 0.06, green: 0.72, blue: 0.51))
            }
            Spacer(minLength: 10)
        }
        .padding(28)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(red: 0.04, green: 0.06, blue: 0.09))
    }

    private func submit() {
        if !onSave(inputText) {
            errorText = "Please enter a valid http:// or https:// server address."
        } else {
            errorText = nil
        }
    }
}

private struct ConnectionErrorOverlay: View {
    let serverURL: String
    let errorMessage: String
    let onRetry: () -> Void
    let onChangeServer: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            Image(systemName: "wifi.exclamationmark")
                .font(.system(size: 34))
                .foregroundStyle(.orange)
            Text("Cannot reach OnlyUs Server")
                .font(.headline)
            Text(serverURL)
                .font(.caption.monospaced())
                .foregroundStyle(.secondary)
            Text(errorMessage)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 340)
            HStack(spacing: 12) {
                Button("Change Server", action: onChangeServer)
                    .buttonStyle(.bordered)
                Button("Retry", action: onRetry)
                    .buttonStyle(.borderedProminent)
            }
        }
        .padding(24)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
        .padding(24)
    }
}
