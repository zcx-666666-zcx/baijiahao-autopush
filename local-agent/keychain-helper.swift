import Foundation
import Security

let args = CommandLine.arguments
guard args.count == 4, ["read", "create"].contains(args[1]),
      args[2] == "cn.baijiahao.autopush.desktop", args[3].count == 64,
      args[3].allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else { exit(2) }

let query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: args[2],
    kSecAttrAccount as String: args[3],
    kSecAttrSynchronizable as String: false
]

if args[1] == "create" {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty, data.count <= 8192 else { exit(2) }
    var item = query
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    let status = SecItemAdd(item as CFDictionary, nil)
    if status == errSecSuccess { exit(0) }
    if status == errSecDuplicateItem { exit(4) }
    if status == errSecInteractionNotAllowed || status == errSecAuthFailed || status == errSecUserCanceled { exit(5) }
    exit(1)
}

var request = query
request[kSecReturnData as String] = true
request[kSecMatchLimit as String] = kSecMatchLimitOne
var result: CFTypeRef?
let status = SecItemCopyMatching(request as CFDictionary, &result)
if status == errSecItemNotFound { exit(3) }
if status == errSecInteractionNotAllowed || status == errSecAuthFailed || status == errSecUserCanceled { exit(5) }
guard status == errSecSuccess, let data = result as? Data, data.count <= 8192 else { exit(1) }
FileHandle.standardOutput.write(data)
