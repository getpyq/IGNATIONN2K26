const DEFAULT_LOGO_SRC =
  '/assets/aistudio/Ignition_2026_Mechanical_Society_Badge_0bda3a82.png';

export function EventLogo({
  eventName,
  className = 'h-14 w-14',
}: {
  eventName: string;
  className?: string;
}) {
  return (
    <div
      className={`overflow-hidden rounded-full border-2 border-[#1b1b1b] bg-[#140c0a] shadow-[3px_3px_0_0_#1b1b1b] shrink-0 ${className}`}
    >
      <img
        src={DEFAULT_LOGO_SRC}
        alt={`${eventName} Official Logo`}
        className="h-full w-full scale-[1.03] object-cover"
      />
    </div>
  );
}
