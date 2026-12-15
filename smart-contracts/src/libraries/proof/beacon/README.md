# Beacon proof libraries: explained

Beginner-level walkthroughs of the low-level tricks in this directory. The NatSpec in each file says
*what* a function does; this file shows *how*, byte by byte.

## Byte reversal (`_toLittleEndian`)

Source: [`ClprBeaconSsz._toLittleEndian`](./ClprBeaconSsz.sol), used by `beaconBlockHeaderRoot` to
turn `slot` and `proposerIndex` into SSZ chunks before hashing the header.

### What it does

It **reverses the order of the 32 bytes** of a 256-bit word: the last byte becomes the first, and
the first becomes the last.

### Why it is needed

The EVM and SSZ write numbers in opposite byte orders:

- The EVM keeps a `uint256` **big-endian**: most significant byte first, so a small number sits
  at the *right* end of the word.
- SSZ encodes a `uint64` as one 32-byte chunk in **little-endian**: least significant byte first,
  then zero padding, so the number sits at the *left* end.

Take `slot = 11460672` (`0xAEE040`, the rotation update's attested slot in the Sepolia Gloas fixture of
`test/libraries/proof/beacon/ClprBeaconSpecGloas.t.sol`):

```
byte position:     0  1  2  3  4  5  6  7  …  29 30 31
EVM word:          00 00 00 00 00 00 00 00  …  ae e0 40     value at the right
SSZ chunk:         40 e0 ae 00 00 00 00 00  …  00 00 00     value at the left
```

Reversing all 32 bytes turns the first line into the second.

### A two-minute refresher

- One byte is two hex digits: `ec`, `15`, `78`.
- A `uint256` is 32 bytes; `bytes32(v)` lays them out from byte 0 (left) to byte 31 (right).
- Shifting by 8 bits moves the word by **one byte**: `>> 8` moves every byte one place right,
  `<< 8` one place left. Bytes pushed past either end are dropped.
- `v & MASK` keeps the bytes where `MASK` has `FF` and zeroes the bytes where it has `00`.
- `a | b` merges two words whose non-zero bytes do not overlap.

### The trick: swap blocks that double in size

Moving 32 bytes one at a time would take 32 steps. Instead, the function swaps neighbouring
**blocks**, and doubles the block size every step:

| Step | Block size | Swaps | After the step, reversed within |
|---|---|---|---|
| 1 | 1 byte | byte 0 ↔ 1, 2 ↔ 3, … | every 2 bytes |
| 2 | 2 bytes | bytes 0–1 ↔ 2–3, … | every 4 bytes |
| 3 | 4 bytes | bytes 0–3 ↔ 4–7, … | every 8 bytes |
| 4 | 8 bytes | bytes 0–7 ↔ 8–15, … | every 16 bytes |
| 5 | 16 bytes | the two halves | the whole word |

Five steps, because 2⁵ = 32.

Steps 1 to 4 share one pattern:

```solidity
v = ((v & MASK_LEFT) >> s) | ((v & MASK_RIGHT) << s);
```

1. `v & MASK_LEFT` keeps the **left** block of every pair and zeroes the rest.
2. `>> s` moves those blocks **right** by one block (`s` bits).
3. `v & MASK_RIGHT` keeps the **right** block of every pair.
4. `<< s` moves those blocks **left** by one block.
5. `|` merges the two: every pair has swapped places.

The masks are that left/right pattern written in hex, repeated across the whole word:

| Step | `s` | `MASK_LEFT` (keeps) | `MASK_RIGHT` (keeps) |
|---|---|---|---|
| 1 | 8 | `FF00 FF00 …`: left byte of each pair | `00FF 00FF …`: right byte |
| 2 | 16 | `FFFF0000 …`: left 2 bytes of each 4 | `0000FFFF …`: right 2 bytes |
| 3 | 32 | `FFFFFFFF00000000 …`: left 4 of each 8 | `00000000FFFFFFFF …`: right 4 |
| 4 | 64 | `FF…FF` (8 bytes) then `00…00` (8 bytes): left 8 of each 16 | the opposite: right 8 |

### Every step, byte by byte

To see where each byte goes, start from a word whose bytes are numbered `00` to `1f` (0 to 31).
`|` marks the block boundaries of the step.

**Step 1**, swap single bytes:

```solidity
v = ((v & 0xFF00FF00…FF00) >> 8) | ((v & 0x00FF00FF…00FF) << 8);
```

```
before:  00 01 | 02 03 | 04 05 | 06 07 | 08 09 | 0a 0b | 0c 0d | 0e 0f | 10 11 | … | 1e 1f
after:   01 00 | 03 02 | 05 04 | 07 06 | 09 08 | 0b 0a | 0d 0c | 0f 0e | 11 10 | … | 1f 1e
```

**Step 2**, swap 2-byte blocks:

```solidity
v = ((v & 0xFFFF0000FFFF0000…) >> 16) | ((v & 0x0000FFFF0000FFFF…) << 16);
```

```
before:  01 00 03 02 | 05 04 07 06 | 09 08 0b 0a | 0d 0c 0f 0e | … | 1d 1c 1f 1e
after:   03 02 01 00 | 07 06 05 04 | 0b 0a 09 08 | 0f 0e 0d 0c | … | 1f 1e 1d 1c
```

**Step 3**, swap 4-byte blocks:

```solidity
v = ((v & 0xFFFFFFFF00000000…) >> 32) | ((v & 0x00000000FFFFFFFF…) << 32);
```

```
before:  03 02 01 00 07 06 05 04 | 0b 0a 09 08 0f 0e 0d 0c | … | 1b 1a 19 18 1f 1e 1d 1c
after:   07 06 05 04 03 02 01 00 | 0f 0e 0d 0c 0b 0a 09 08 | … | 1f 1e 1d 1c 1b 1a 19 18
```

**Step 4**, swap 8-byte blocks:

```solidity
v = ((v & 0xFFFFFFFFFFFFFFFF0000000000000000…) >> 64) | ((v & 0x0000000000000000FFFFFFFFFFFFFFFF…) << 64);
```

```
before:  07 06 … 01 00 0f 0e … 09 08 | 17 16 … 11 10 1f 1e … 19 18
after:   0f 0e … 09 08 07 06 … 01 00 | 1f 1e … 19 18 17 16 … 11 10
```

**Step 5**, swap the two 16-byte halves:

```solidity
return bytes32((v >> 128) | (v << 128));
```

Only one pair is left, so no mask is needed: `v >> 128` drops the old right half and `v << 128`
drops the old left half, because bits shifted past the end of 256 bits are discarded.

```
before:  0f 0e 0d … 01 00 | 1f 1e 1d … 11 10
after:   1f 1e 1d … 11 10 | 0f 0e 0d … 01 00      fully reversed
```

### The real example

The same five steps on `slot = 11460672`:

```
start:   00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 ae e0 40
step 1:  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 ae 00 40 e0
step 2:  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 40 e0 ae 00
step 3:  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 40 e0 ae 00 00 00 00 00
step 4:  00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 40 e0 ae 00 00 00 00 00 00 00 00 00 00 00 00 00
step 5:  40 e0 ae 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00 00
```

The first eight bytes, `40 e0 ae 00 00 00 00 00`, are the slot in little-endian. The other 24 are
the zero padding SSZ requires.

### Why not a loop

A byte-by-byte loop costs 32 iterations of shift, mask and merge. The masked swaps cost five steps
of a few cheap opcodes each, with no loop and no memory. It is the standard divide-and-conquer
swap, the same idea used for bit reversal.

The function reverses all 32 bytes, so it works for any `uint256`. For a `uint64` the upper 24
bytes are zero, so the value ends up at the left with zero padding after it.

### Check it yourself

```python
# Each mask is the "left block" pattern repeated across the 32-byte word (64 hex digits).
MASK_LEFT = {8: "ff00", 16: "ffff0000", 32: "ffffffff00000000", 64: "ffffffffffffffff0000000000000000"}

v = 11460672
for s, unit in MASK_LEFT.items():
    left = int(unit * (64 // len(unit)), 16)
    right = left >> s                       # the same pattern, one block to the right
    v = ((v & left) >> s) | ((v & right) << s)
v = ((v >> 128) | (v << 128)) & (2**256 - 1)  # step 5; the & keeps 256 bits, as the EVM does
print(v.to_bytes(32, "big").hex(" "))      # 40 e0 ae 00 00 … 00
```
