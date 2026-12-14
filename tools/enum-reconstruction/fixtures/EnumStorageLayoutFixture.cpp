// Standalone ABI fixture showing why an enum's property storage representation matters.
#include <cstddef>
#include <cstdint>
#include <climits>
#include <type_traits>

#include "../../../Client/SDK/Basic.hpp"

namespace EnumStorageFixture {

/** Models a reflected byte-backed enum property without changing the enum's native type. */
template <typename EnumType>
struct EnumAsByteStorage {
	std::uint8_t value;
};

/** Represents the native enum definition whose property is stored as one byte. */
enum class NativeMode : std::int32_t {
	Disabled = 0,
	Enabled = 1,
};

/** Represents the original structure layout when the enum property uses byte storage. */
struct OriginalPropertyLayout {
	std::uint8_t leadingByte;
	EnumAsByteStorage<NativeMode> mode;
	std::uint32_t trailingValue;
};

/** Represents the broken layout if the enum is widened without its property wrapper. */
struct WidenedEnumLayout {
	std::uint8_t leadingByte;
	NativeMode mode;
	std::uint32_t trailingValue;
};

static_assert(sizeof(EnumAsByteStorage<NativeMode>) == 1);
static_assert(sizeof(SDK::T1ByteEnum<NativeMode>) == 1);
static_assert(alignof(SDK::T1ByteEnum<NativeMode>) == alignof(std::uint8_t));
static_assert(std::is_standard_layout_v<SDK::T1ByteEnum<NativeMode>>);
static_assert(std::is_trivially_copyable_v<SDK::T1ByteEnum<NativeMode>>);
static_assert(offsetof(SDK::T1ByteEnum<NativeMode>, EnumValue) == 0);
static_assert(offsetof(OriginalPropertyLayout, trailingValue) == 4);
static_assert(offsetof(WidenedEnumLayout, trailingValue) == 8);
static_assert(sizeof(OriginalPropertyLayout) == 8);
static_assert(sizeof(WidenedEnumLayout) == 12);

/** Confirms the MSVC x64 plain-char behavior required by native char enums. */
static_assert(CHAR_MIN == -128);

/** Keeps negative native char values valid through the verified byte wrapper. */
enum class NativeCharMode : char {
	Invalid = -1,
};

constexpr SDK::T1ByteEnum<NativeCharMode> WrappedInvalid = NativeCharMode::Invalid;
static_assert(WrappedInvalid.EnumValue == 255);
static_assert(static_cast<NativeCharMode>(WrappedInvalid) == NativeCharMode::Invalid);

} // namespace EnumStorageFixture
