// Standalone ABI fixture showing why an enum's property storage representation matters.
#include <cstddef>
#include <cstdint>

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
static_assert(offsetof(OriginalPropertyLayout, trailingValue) == 4);
static_assert(offsetof(WidenedEnumLayout, trailingValue) == 8);
static_assert(sizeof(OriginalPropertyLayout) == 8);
static_assert(sizeof(WidenedEnumLayout) == 12);

} // namespace EnumStorageFixture
