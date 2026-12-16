import Foundation

/// Pure-Swift BEP-3 Bencode decoder and encoder for magnet metadata (`ut_metadata`) and HTTP trackers.
indirect enum BencodeValue: Equatable {
    case int(Int64)
    case bytes(Data)
    case list([BencodeValue])
    case dict([String: BencodeValue])

    var intValue: Int64? {
        if case .int(let v) = self { return v }
        return nil
    }

    var dataValue: Data? {
        if case .bytes(let d) = self { return d }
        return nil
    }

    var stringValue: String? {
        if case .bytes(let d) = self { return String(data: d, encoding: .utf8) }
        return nil
    }

    var listValue: [BencodeValue]? {
        if case .list(let l) = self { return l }
        return nil
    }

    var dictValue: [String: BencodeValue]? {
        if case .dict(let d) = self { return d }
        return nil
    }

    subscript(key: String) -> BencodeValue? {
        dictValue?[key]
    }
}

enum Bencode {
    static func decode(_ data: Data) -> (value: BencodeValue, consumed: Int)? {
        var idx = 0
        guard let v = parse(data, idx: &idx) else { return nil }
        return (v, idx)
    }

    static func encode(_ value: BencodeValue) -> Data {
        var out = Data()
        write(value, to: &out)
        return out
    }

    private static func write(_ value: BencodeValue, to out: inout Data) {
        switch value {
        case .int(let n):
            out.append(contentsOf: "i\(n)e".utf8)
        case .bytes(let d):
            out.append(contentsOf: "\(d.count):".utf8)
            out.append(d)
        case .list(let arr):
            out.append(UInt8(ascii: "l"))
            for item in arr { write(item, to: &out) }
            out.append(UInt8(ascii: "e"))
        case .dict(let map):
            out.append(UInt8(ascii: "d"))
            for k in map.keys.sorted() {
                write(.bytes(Data(k.utf8)), to: &out)
                if let v = map[k] { write(v, to: &out) }
            }
            out.append(UInt8(ascii: "e"))
        }
    }

    private static func parse(_ data: Data, idx: inout Int) -> BencodeValue? {
        guard idx < data.count else { return nil }
        let ch = data[idx]
        if ch == UInt8(ascii: "i") {
            idx += 1
            let start = idx
            while idx < data.count && data[idx] != UInt8(ascii: "e") { idx += 1 }
            guard idx < data.count,
                  let s = String(data: data.subdata(in: start..<idx), encoding: .ascii),
                  let n = Int64(s) else { return nil }
            idx += 1
            return .int(n)
        } else if ch == UInt8(ascii: "l") {
            idx += 1
            var arr = [BencodeValue]()
            while idx < data.count && data[idx] != UInt8(ascii: "e") {
                guard let v = parse(data, idx: &idx) else { return nil }
                arr.append(v)
            }
            guard idx < data.count else { return nil }
            idx += 1
            return .list(arr)
        } else if ch == UInt8(ascii: "d") {
            idx += 1
            var map = [String: BencodeValue]()
            while idx < data.count && data[idx] != UInt8(ascii: "e") {
                guard let kVal = parse(data, idx: &idx), let k = kVal.stringValue,
                      let v = parse(data, idx: &idx) else { return nil }
                map[k] = v
            }
            guard idx < data.count else { return nil }
            idx += 1
            return .dict(map)
        } else if ch >= UInt8(ascii: "0") && ch <= UInt8(ascii: "9") {
            let start = idx
            while idx < data.count && data[idx] != UInt8(ascii: ":") { idx += 1 }
            guard idx < data.count,
                  let lenStr = String(data: data.subdata(in: start..<idx), encoding: .ascii),
                  let len = Int(lenStr), len >= 0, idx + 1 + len <= data.count else { return nil }
            idx += 1
            let bytes = data.subdata(in: idx..<(idx + len))
            idx += len
            return .bytes(bytes)
        }
        return nil
    }
}
